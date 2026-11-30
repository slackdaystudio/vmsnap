import { sep } from 'path';
import { execFile, spawn } from 'child_process';
import { createReadStream, createWriteStream } from 'fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'fs/promises';
import { pipeline } from 'stream/promises';
import util from 'util';
import dayjs from 'dayjs';
import {
  logger,
  ERR_BACKUP,
  ERR_DOMAINS,
  ERR_GROUPBY,
  ERR_INVALID_ARGS,
  ERR_OUTPUT_DIR,
  ERR_PARENT_MISMATCH,
} from '../vmsnap.js';
import { createError, fileExists } from './general.js';
import {
  FREQUENCY_MONTHLY,
  PRUNING_FREQUENCIES,
  checkGroupByMatches,
  getBackupFolder,
  isPruningRequired,
  pruneLastMonthsBackups,
} from './libnbdbackup.js';
import {
  DOMAIN_REGEX,
  LEVEL_FULL,
  LEVEL_INC,
  PARENT_REGEX,
} from './produce.js';

/**
 * Stream mode, receiver side.  Runs a source command (normally ssh to the
 * hypervisor's producer) that writes one backup to stdout as a zip, checks
 * the zip, and only then adds it to the domain's backup chain.  The receiver
 * decides everything: full or incremental, the parent checkpoint, groupBy and
 * pruning.
 *
 * The chain rule: a chain never gets a link that doesn't follow from the one
 * before it.  Any failure leaves the chain as it was and makes the next run a
 * full; a full in the middle of a period moves the old chain aside
 * (<chain>.broken-<time>) for pruning to remove with its period.
 *
 * @author: Philip J. Guinchard <phil.guinchard@slackdaystudio.ca>
 */

export const UNZIP = 'unzip';

const execFileAsync = util.promisify(execFile);

// Staging folders live beside the chains, so moving files into a chain is a
// rename on the same filesystem.
const STAGING_PREFIX = '.vmsnap-staging-';

// Left in a chain folder after a failed run: the next run takes a full.
const NEEDS_FULL_MARKER = '.vmsnap-needs-full';

const BROKEN_SUFFIX = '.broken-';

const CHECKPOINT_FOLDER = 'checkpoints';

// Names allowed in a zip: plain files at the top, checkpoint XML in one
// folder.  Anything else (absolute paths, "..", other folders) is refused
// before extraction.
const ZIP_FILE_REGEX = /^(?!\.+$)[A-Za-z0-9_.+-]+$/;

const ZIP_CHECKPOINT_REGEX = /^checkpoints\/virtnbdbackup\.[0-9]+\.xml$/;

// One line of `unzip -Z`: the mode, then 7 columns, then the name.
const ZIPINFO_LINE_REGEX = /^(\S{10})\s+(?:\S+\s+){7}(.+)$/;

// The sparse stream frames virtnbdbackup writes to its data files.
const FRAME_LENGTH = 40;

const STOP_FRAME = `stop ${'0'.repeat(16)} ${'0'.repeat(16)}\r\n`;

const META_FRAME_REGEX = /^meta [0-9a-f]{16} ([0-9a-f]{16})\r\n$/;

/**
 * Computes the adler32 checksum of a file, the same way virtnbdrestore's
 * verify does.
 *
 * @param {string} path the file
 * @returns {Promise<number>} the checksum
 */
const adler32 = async (path) => {
  // Largest n such that 255n(n+1)/2 + (n+1)(65520) stays below 2^32, the
  // usual adler32 bound; doubles would allow more, but it costs nothing.
  const NMAX = 5552;

  let a = 1;
  let b = 0;

  for await (const chunk of createReadStream(path, {
    highWaterMark: 1 << 20,
  })) {
    let i = 0;

    while (i < chunk.length) {
      const end = Math.min(i + NMAX, chunk.length);

      for (; i < end; i++) {
        a += chunk[i];
        b += a;
      }

      a %= 65521;
      b %= 65521;
    }
  }

  return (b * 65536 + a) >>> 0;
};

/**
 * Checks the receiver's arguments.
 *
 * @param {object} args the command line arguments
 * @returns {Array<string>} the domains to receive
 */
const checkReceiveArgs = ({ domains, output, source, groupBy }) => {
  if (typeof domains !== 'string' || domains.length === 0) {
    throw createError('No domains specified', ERR_DOMAINS);
  }

  // The receiver has no libvirt to expand globs against: name each domain.
  const parsed = [...new Set(domains.split(','))];

  const invalid = parsed.filter((d) => !DOMAIN_REGEX.test(d));

  if (invalid.length > 0) {
    throw createError(
      `Stream mode takes plain domain names, got: ${invalid.join(', ')}`,
      ERR_DOMAINS,
    );
  }

  if (typeof output !== 'string' || output.length === 0) {
    throw createError('No output directory specified', ERR_OUTPUT_DIR);
  }

  if (
    typeof source !== 'string' ||
    !source.includes('{domain}') ||
    !source.includes('{level}')
  ) {
    throw createError(
      '--source must be a command with {domain} and {level} (and {parent}) in it',
      ERR_INVALID_ARGS,
    );
  }

  if (!PRUNING_FREQUENCIES.includes(groupBy)) {
    throw createError(
      `Invalid groupBy: ${groupBy} (expected one of: ${PRUNING_FREQUENCIES.join(', ')})`,
      ERR_GROUPBY,
    );
  }

  return parsed;
};

/**
 * Turns the source template into a command line.  It is split on whitespace
 * and run without a shell; a word that is only "{parent}" is dropped for a
 * full.
 *
 * @param {string} template e.g. "ssh lakepull@janus vmbackup {domain} {level} {parent}"
 * @param {object} values the domain, level and parent
 * @returns {Array<string>} the command and its arguments
 */
const buildSourceCommand = (template, { domain, level, parent = '' }) =>
  template
    .trim()
    .split(/\s+/)
    .map((word) =>
      word
        .replaceAll('{domain}', domain)
        .replaceAll('{level}', level)
        .replaceAll('{parent}', parent),
    )
    .filter((word) => word.length > 0);

/**
 * Reads a checkpoint list (DOMAIN.cpt) and checks that it is one.
 *
 * @param {string} path the file
 * @returns {Promise<Array<string>|undefined>} the checkpoint names, oldest
 * first, or undefined if the file is missing or not a checkpoint list
 */
const readCheckpointList = async (path) => {
  try {
    const list = JSON.parse(await readFile(path, 'utf8'));

    if (
      Array.isArray(list) &&
      list.length > 0 &&
      list.every((c) => typeof c === 'string' && PARENT_REGEX.test(c))
    ) {
      return list;
    }
  } catch {
    // Missing or unreadable, same as not a list
  }

  return undefined;
};

/**
 * Decides the level of the next backup for a chain.
 *
 * @param {string} chainDir the current period's chain folder
 * @param {string} domain the domain
 * @returns {Promise<object>} the level, the parent for an incremental, the
 * chain's checkpoints, and whether a chain folder exists
 */
const planBackup = async (chainDir, domain) => {
  if (!(await fileExists(chainDir))) {
    return { level: LEVEL_FULL, chainExists: false, checkpoints: [] };
  }

  if (await fileExists(`${chainDir}${sep}${NEEDS_FULL_MARKER}`)) {
    logger.warn(`The last run for ${domain} failed, taking a full`);

    return { level: LEVEL_FULL, chainExists: true, checkpoints: [] };
  }

  const checkpoints = await readCheckpointList(
    `${chainDir}${sep}${domain}.cpt`,
  );

  if (checkpoints === undefined) {
    logger.warn(`${chainDir} has no checkpoint list, taking a full`);

    return { level: LEVEL_FULL, chainExists: true, checkpoints: [] };
  }

  return {
    level: LEVEL_INC,
    parent: checkpoints[checkpoints.length - 1],
    chainExists: true,
    checkpoints,
  };
};

/**
 * Runs the source command and writes its stdout to a file.
 *
 * @param {Array<string>} command the command and its arguments
 * @param {string} zipPath where to write the stream
 * @returns {Promise<number|string>} the command's exit code, or the signal
 * that ended it
 * @throws if the command can't start or the stream can't be written, so a
 * local problem isn't reported as the source's
 */
const fetchStream = async (command, zipPath) => {
  const child = spawn(command[0], command.slice(1), {
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  const exited = new Promise((resolve, reject) => {
    child.on('error', (err) =>
      reject(new Error(`The source command could not start: ${err.message}`)),
    );

    child.on('close', (code, signal) => resolve(code ?? signal));
  });

  // It can fail while the pipe below is still being awaited; the error still
  // reaches the caller through the return.
  exited.catch(() => {});

  try {
    await pipeline(child.stdout, createWriteStream(zipPath));
  } catch (err) {
    // A full disk, say.  Stop the source so it doesn't hang on a full pipe.
    child.kill();

    await exited.catch(() => {});

    throw new Error(`Writing the stream to ${zipPath} failed: ${err.message}`);
  }

  return exited;
};

/**
 * Checks a zip's entries before anything is extracted: names, types, and the
 * CRC of every entry.
 *
 * @param {string} zipPath the zip
 */
const checkZip = async (zipPath) => {
  // -t tests every entry's CRC: a cut or corrupted stream fails here.
  await execFileAsync(UNZIP, ['-tqq', zipPath]);

  const { stdout: names } = await execFileAsync(UNZIP, ['-Z1', zipPath], {
    maxBuffer: 1 << 24,
  });

  const { stdout: listing } = await execFileAsync(UNZIP, ['-Z', zipPath], {
    maxBuffer: 1 << 24,
  });

  const entries = names.split('\n').filter((n) => n.length > 0);

  for (const name of entries) {
    if (
      !ZIP_FILE_REGEX.test(name) &&
      !ZIP_CHECKPOINT_REGEX.test(name) &&
      name !== `${CHECKPOINT_FOLDER}/`
    ) {
      throw new Error(`Unexpected entry in the stream: ${name}`);
    }
  }

  const modes = listing
    .split('\n')
    .map((line) => ZIPINFO_LINE_REGEX.exec(line))
    .filter((m) => m !== null);

  if (modes.length !== entries.length) {
    throw new Error(
      `Could not read the type of every entry (${modes.length} of ${entries.length})`,
    );
  }

  for (const [, mode, name] of modes) {
    const isFolder = name === `${CHECKPOINT_FOLDER}/`;

    if (isFolder ? mode[0] !== 'd' : !['-', '?'].includes(mode[0])) {
      throw new Error(`Unexpected entry type ${mode} for ${name}`);
    }
  }
};

/**
 * Reads the metadata frame at the start of a virtnbdbackup data file, and
 * checks that the file ends with a stop frame.
 *
 * @param {string} path the data file
 * @returns {Promise<object>} the metadata
 */
const readStreamMetadata = async (path) => {
  const handle = await open(path, 'r');

  try {
    const { size } = await handle.stat();

    const header = Buffer.alloc(FRAME_LENGTH);

    await handle.read(header, 0, FRAME_LENGTH, 0);

    const match = META_FRAME_REGEX.exec(header.toString('latin1'));

    if (match === null) {
      throw new Error(`${path} does not start with a metadata frame`);
    }

    const length = parseInt(match[1], 16);

    if (length > 1 << 16 || FRAME_LENGTH + length > size) {
      throw new Error(`${path} has an invalid metadata frame`);
    }

    const json = Buffer.alloc(length);

    await handle.read(json, 0, length, FRAME_LENGTH);

    const meta = JSON.parse(json.toString('utf8'));

    // An uncompressed stream ends with a stop frame; a compressed one has a
    // trailer after it, so only the start is checked there.
    if (meta.compressed === false) {
      const tail = Buffer.alloc(FRAME_LENGTH);

      await handle.read(tail, 0, FRAME_LENGTH, size - FRAME_LENGTH);

      if (tail.toString('latin1') !== STOP_FRAME) {
        throw new Error(`${path} does not end with a stop frame`);
      }
    }

    return meta;
  } finally {
    await handle.close();
  }
};

/**
 * Checks that the extracted backup is the one asked for and follows from the
 * chain: the checkpoint list, and the metadata of every data file.
 *
 * @param {string} dir the extracted backup
 * @param {string} domain the domain
 * @param {object} plan the level, parent and chain checkpoints
 * @returns {Promise<Array<string>>} the data files
 */
const checkBackup = async (dir, domain, plan) => {
  const checkpoints = await readCheckpointList(`${dir}${sep}${domain}.cpt`);

  if (checkpoints === undefined) {
    throw new Error(`The stream has no checkpoint list for ${domain}`);
  }

  const latest = checkpoints[checkpoints.length - 1];

  const expected =
    plan.level === LEVEL_FULL ? [latest] : [...plan.checkpoints, latest];

  if (
    checkpoints.length !== expected.length ||
    checkpoints.some((c, i) => c !== expected[i]) ||
    (plan.level === LEVEL_INC && plan.checkpoints.includes(latest))
  ) {
    throw new Error(
      `The stream's checkpoints (${checkpoints.join(', ')}) don't follow ` +
        `from the chain (${plan.checkpoints.join(', ') || 'none'})`,
    );
  }

  const dataFiles = (await readdir(dir)).filter((f) => f.endsWith('.data'));

  if (dataFiles.length === 0) {
    throw new Error('The stream has no data files');
  }

  for (const file of dataFiles) {
    const meta = await readStreamMetadata(`${dir}${sep}${file}`);

    const isIncremental = plan.level === LEVEL_INC;

    // virtnbdbackup quietly turns an incremental into a full when the parent
    // checkpoint is invalid, so the level is checked as well as the parent.
    if (
      meta.checkpointName !== latest ||
      meta.incremental !== isIncremental ||
      (isIncremental && meta.parentCheckpoint !== plan.parent)
    ) {
      throw new Error(
        `${file} is not the expected ${plan.level} backup ` +
          `(checkpoint ${meta.checkpointName}, parent ` +
          `${meta.parentCheckpoint || 'none'}, incremental ${meta.incremental})`,
      );
    }
  }

  return dataFiles;
};

/**
 * Moves a checked backup into the chain.  The checkpoint list moves last: it
 * names the chain's latest checkpoint, so until it moves the chain still
 * points at its old end.
 *
 * @param {string} dir the extracted backup
 * @param {string} chainDir the chain folder
 * @param {string} domain the domain
 * @param {object} plan the level and whether a chain folder exists
 */
const promote = async (dir, chainDir, domain, plan) => {
  if (plan.level === LEVEL_FULL && plan.chainExists) {
    const broken = `${chainDir}${BROKEN_SUFFIX}${dayjs().format('YYYYMMDDHHmmss')}`;

    logger.warn(`Moving the old chain of ${domain} aside to ${broken}`);

    await rename(chainDir, broken);
  }

  await mkdir(`${chainDir}${sep}${CHECKPOINT_FOLDER}`, { recursive: true });

  const cpt = `${domain}.cpt`;

  for (const entry of await readdir(dir)) {
    if (entry === cpt) {
      continue;
    }

    if (entry === CHECKPOINT_FOLDER) {
      for (const file of await readdir(`${dir}${sep}${entry}`)) {
        await rename(
          `${dir}${sep}${entry}${sep}${file}`,
          `${chainDir}${sep}${entry}${sep}${file}`,
        );
      }

      continue;
    }

    await rename(`${dir}${sep}${entry}`, `${chainDir}${sep}${entry}`);
  }

  await rename(`${dir}${sep}${cpt}`, `${chainDir}${sep}${cpt}`);

  await rm(`${chainDir}${sep}${NEEDS_FULL_MARKER}`, { force: true });
};

/**
 * Removes staging folders that a killed run left behind.
 *
 * @param {string} domainDir the domain's backup folder
 */
const clearStaging = async (domainDir) => {
  for (const entry of await readdir(domainDir)) {
    if (entry.startsWith(STAGING_PREFIX)) {
      logger.info(`Removing leftover staging folder ${entry}`);

      await rm(`${domainDir}${sep}${entry}`, { recursive: true, force: true });
    }
  }
};

/**
 * Fetches one backup into a staging folder and checks it.
 *
 * @param {string} domain the domain
 * @param {object} plan the level, parent and chain checkpoints
 * @param {string} staging the staging folder
 * @param {string} source the source command template
 * @returns {Promise<string>} the folder holding the checked backup
 */
const fetchBackup = async (domain, plan, staging, source) => {
  await rm(staging, { recursive: true, force: true });

  // Not recursive: the domain folder exists by now, and a recursive mkdir
  // reports a full disk as ENOENT.
  await mkdir(staging);

  const zipPath = `${staging}${sep}stream.zip`;

  const command = buildSourceCommand(source, { domain, ...plan });

  logger.info(
    `Receiving ${plan.level} backup of ${domain}` +
      (plan.parent ? ` after ${plan.parent}` : ''),
  );

  const code = await fetchStream(command, zipPath);

  if (code === ERR_PARENT_MISMATCH) {
    throw createError(
      `The producer refused ${plan.parent} as the parent of ${domain}`,
      ERR_PARENT_MISMATCH,
    );
  }

  if (code !== 0) {
    throw new Error(
      typeof code === 'number'
        ? `The source command failed with code ${code}`
        : `The source command was ended by ${code}`,
    );
  }

  await checkZip(zipPath);

  const dir = `${staging}${sep}backup`;

  await execFileAsync(UNZIP, ['-qq', zipPath, '-d', dir]);

  await rm(zipPath);

  // checkZip refused symlink entries; make sure none appeared anyway.  The
  // checkpoint folder is the only folder a stream may hold.
  const entries = (await readdir(dir)).map((e) => `${dir}${sep}${e}`);

  if (await fileExists(`${dir}${sep}${CHECKPOINT_FOLDER}`)) {
    for (const e of await readdir(`${dir}${sep}${CHECKPOINT_FOLDER}`)) {
      entries.push(`${dir}${sep}${CHECKPOINT_FOLDER}${sep}${e}`);
    }
  }

  for (const entry of entries) {
    if ((await lstat(entry)).isSymbolicLink()) {
      throw new Error(`Unexpected symlink in the stream: ${entry}`);
    }
  }

  const dataFiles = await checkBackup(dir, domain, plan);

  // Stream backups carry no checksums; write them so that
  // `virtnbdrestore -a verify` works on the chain.
  for (const file of dataFiles) {
    await writeFile(
      `${dir}${sep}${file}.chksum`,
      `${await adler32(`${dir}${sep}${file}`)}`,
    );
  }

  return dir;
};

/**
 * Receives one backup of a domain into its chain.
 *
 * @param {string} domain the domain
 * @param {object} args the command line arguments
 * @returns {Promise<boolean>} true if the chain gained a backup
 */
const receiveDomain = async (domain, { output, source, groupBy, prune }) => {
  const domainDir = `${output}${sep}${domain}`;

  const chainDir = `${domainDir}${sep}${getBackupFolder(groupBy)}`;

  const staging = `${domainDir}${sep}${STAGING_PREFIX}${process.pid}`;

  await mkdir(domainDir, { recursive: true });

  await clearStaging(domainDir);

  let plan = await planBackup(chainDir, domain);

  try {
    let dir;

    try {
      dir = await fetchBackup(domain, plan, staging, source);
    } catch (err) {
      if (err.code !== ERR_PARENT_MISMATCH) {
        throw err;
      }

      // The producer has moved past the chain (a lost stream, a rebuilt
      // host): the chain can't continue, so start over now rather than
      // wait a night.
      logger.warn(`${err.message}, taking a full`);

      plan = { level: LEVEL_FULL, chainExists: true, checkpoints: [] };

      dir = await fetchBackup(domain, plan, staging, source);
    }

    await promote(dir, chainDir, domain, plan);
  } catch (err) {
    logger.error(`Receiving ${domain} failed: ${err.message}`);

    if (await fileExists(chainDir)) {
      await writeFile(`${chainDir}${sep}${NEEDS_FULL_MARKER}`, '');
    }

    return false;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  logger.info(`Received ${plan.level} backup of ${domain}`);

  if (await isPruningRequired(domain, groupBy, prune, output)) {
    logger.info('Middle of the current backup window, pruning old backups');

    await pruneLastMonthsBackups(domain, groupBy, output);

    await pruneBrokenChains(domainDir, groupBy);
  }

  return true;
};

/**
 * Removes the chains a mid-period full moved aside in the previous period.
 *
 * @param {string} domainDir the domain's backup folder
 * @param {string} groupBy the groupBy
 */
const pruneBrokenChains = async (domainDir, groupBy) => {
  const prefix = `${getBackupFolder(groupBy, false)}${BROKEN_SUFFIX}`;

  for (const entry of await readdir(domainDir)) {
    if (entry.startsWith(prefix)) {
      logger.info(`Pruning ${entry}`);

      await rm(`${domainDir}${sep}${entry}`, { recursive: true, force: true });
    }
  }
};

/**
 * Receives one backup of each domain from the source command.
 *
 * @param {object} args the command line arguments (domains, output, source,
 * groupBy, prune, force)
 */
const performReceive = async (args) => {
  const { groupBy = FREQUENCY_MONTHLY } = args;

  const domains = checkReceiveArgs({ ...args, groupBy });

  if (!args.force) {
    const newChains = [];

    for (const domain of domains) {
      if (
        !(await fileExists(
          `${args.output}${sep}${domain}${sep}${getBackupFolder(groupBy)}`,
        ))
      ) {
        newChains.push(domain);
      }
    }

    await checkGroupByMatches(newChains, groupBy, args.output);
  }

  const failed = [];

  for (const domain of domains) {
    if (!(await receiveDomain(domain, { ...args, groupBy }))) {
      failed.push(domain);
    }
  }

  if (failed.length > 0) {
    throw createError(`Receiving failed for: ${failed.join(', ')}`, ERR_BACKUP);
  }
};

export {
  adler32,
  buildSourceCommand,
  checkBackup,
  checkReceiveArgs,
  checkZip,
  planBackup,
  performReceive,
  readStreamMetadata,
};
