import { sep, isAbsolute } from 'path';
import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { mkdir, readdir, readFile, rm } from 'fs/promises';
import {
  logger,
  ERR_BACKUP,
  ERR_DOMAINS,
  ERR_INVALID_ARGS,
  ERR_PARENT_MISMATCH,
} from '../vmsnap.js';
import { domainExists, findLeafCheckpoints } from './virsh.js';
import { createError } from './general.js';
import { BACKUP } from './libnbdbackup.js';

/**
 * Stream mode, producer side.  Runs one virtnbdbackup with its output on
 * stdout (an uncompressed zip) for a receiver on another host to read, e.g.
 * through an ssh forced command.  The producer decides nothing: the receiver
 * picks the level and names the parent checkpoint its chain ends at, and the
 * producer refuses an incremental whose parent isn't the domain's latest
 * checkpoint.
 *
 * Nothing but the backup stream may reach stdout, so every log line goes to
 * stderr (see the logger setup in vmsnap.js).
 *
 * @author: Philip J. Guinchard <phil.guinchard@slackdaystudio.ca>
 */

export const LEVEL_FULL = 'full';

export const LEVEL_INC = 'inc';

// One plain domain name: no globs, lists, paths, shell characters, or a name
// made only of dots (".." would leave the state or output directory).
export const DOMAIN_REGEX = /^(?!\.+$)[A-Za-z0-9_.+-]+$/;

// The checkpoint names virtnbdbackup creates.
export const PARENT_REGEX = /^virtnbdbackup\.[0-9]+$/;

// In stdout mode virtnbdbackup keeps its state in the directory it runs from:
// the checkpoint list (DOMAIN.cpt) and the checkpoint XML folder.  Everything
// else it leaves there (logs, VM config, loader and nvram copies, qcow info,
// checksums) is also inside the zip it streamed.
const CHECKPOINT_FOLDER = 'checkpoints';

/**
 * Checks the producer's arguments.  They arrive from another host, so anything
 * unexpected is refused rather than corrected.
 *
 * @param {object} args the command line arguments
 * @returns {object} the checked domain, level, parent and state directory
 */
const checkProduceArgs = ({ domains, level, parent, statedir }) => {
  if (typeof domains !== 'string' || !DOMAIN_REGEX.test(domains)) {
    throw createError(
      `Stream mode takes exactly one domain name, got: ${domains}`,
      ERR_DOMAINS,
    );
  }

  if (level !== LEVEL_FULL && level !== LEVEL_INC) {
    throw createError(
      `Invalid level: ${level} (expected ${LEVEL_FULL} or ${LEVEL_INC})`,
      ERR_INVALID_ARGS,
    );
  }

  if (level === LEVEL_INC) {
    if (typeof parent !== 'string' || !PARENT_REGEX.test(parent)) {
      throw createError(
        `An incremental needs --parent=virtnbdbackup.N, got: ${parent}`,
        ERR_INVALID_ARGS,
      );
    }
  } else if (parent !== undefined) {
    throw createError('A full backup takes no --parent', ERR_INVALID_ARGS);
  }

  if (typeof statedir !== 'string' || !isAbsolute(statedir)) {
    throw createError(
      `--statedir must be an absolute path, got: ${statedir}`,
      ERR_INVALID_ARGS,
    );
  }

  return { domain: domains, level, parent, statedir };
};

/**
 * Reads the checkpoint list virtnbdbackup keeps in the domain's state
 * directory.
 *
 * @param {string} stateDir the domain's state directory
 * @param {string} domain the domain
 * @returns {Promise<Array<string>>} the checkpoint names, oldest first, or an
 * empty list if there is no readable list
 */
const readStateCheckpoints = async (stateDir, domain) => {
  try {
    const content = await readFile(`${stateDir}${sep}${domain}.cpt`, 'utf8');

    const checkpoints = JSON.parse(content);

    return Array.isArray(checkpoints) ? checkpoints : [];
  } catch {
    return [];
  }
};

/**
 * Removes what earlier runs left in the state directory besides the checkpoint
 * state.  Each run leaves several MB (the loader and nvram copies) that the
 * zip already carried, so without this the state directory grows every day.
 *
 * @param {string} stateDir the domain's state directory
 * @param {string} domain the domain
 */
const clearLeftovers = async (stateDir, domain) => {
  const keep = [`${domain}.cpt`, CHECKPOINT_FOLDER];

  for (const entry of await readdir(stateDir)) {
    if (!keep.includes(entry)) {
      await rm(`${stateDir}${sep}${entry}`, { recursive: true, force: true });
    }
  }
};

/**
 * Refuses an incremental unless both the state directory and libvirt agree
 * that the domain's latest checkpoint is the receiver's parent.  Anything
 * else means the receiver's chain no longer follows from the domain's
 * checkpoints (a lost stream, a checkpoint taken by hand, a rebuilt host).
 *
 * @param {string} stateDir the domain's state directory
 * @param {string} domain the domain
 * @param {string} parent the checkpoint the receiver's chain ends at
 */
const checkParent = async (stateDir, domain, parent) => {
  const stateCheckpoints = await readStateCheckpoints(stateDir, domain);

  const latestInState = stateCheckpoints[stateCheckpoints.length - 1];

  const leaves = await findLeafCheckpoints(domain);

  const latestInLibvirt = leaves.length === 1 ? leaves[0] : undefined;

  if (latestInState !== parent || latestInLibvirt !== parent) {
    throw createError(
      `Parent mismatch for ${domain}: the receiver has ${parent}, ` +
        `the state directory ends at ${latestInState ?? 'nothing'}, ` +
        `libvirt's leaf checkpoints are ${leaves.join(', ') || 'none'}. ` +
        'Take a full backup',
      ERR_PARENT_MISMATCH,
    );
  }
};

// A virtnbdbackup log line worth showing without --verbose.  Lines without a
// "[date] LEVEL" prefix (a Python traceback, say) are always shown.
const LOG_LINE_REGEX = /^\[[^\]]+\] ([A-Z]+) /;

const SHOWN_LEVELS = ['WARNING', 'ERROR', 'CRITICAL'];

/**
 * Decides whether a virtnbdbackup log line goes to stderr.  Every run logs
 * about 40 INFO lines, and the full log is in the zip (and in the state
 * directory after a failed run), so by default only the lines that need a
 * reader are shown.
 *
 * @param {string} line the log line
 * @param {boolean} verbose true to show every line
 * @returns {boolean} true if the line should be shown
 */
const isShownLogLine = (line, verbose) => {
  if (verbose) {
    return true;
  }

  const match = LOG_LINE_REGEX.exec(line);

  return match === null || SHOWN_LEVELS.includes(match[1]);
};

/**
 * Streams one backup of a domain to stdout.
 *
 * @param {object} args the command line arguments (domains, level, parent,
 * statedir, connect, socketfile, verbose)
 */
const performProduce = async (args) => {
  const { domain, level, parent, statedir } = checkProduceArgs(args);

  if (!(await domainExists(domain))) {
    throw createError(`${domain} does not exist`, ERR_DOMAINS);
  }

  const stateDir = `${statedir}${sep}${domain}`;

  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  if (level === LEVEL_INC) {
    await checkParent(stateDir, domain, parent);
  }

  await clearLeftovers(stateDir, domain);

  // -S starts an offline domain paused (libvirt destroys it again when
  // virtnbdbackup's connection closes) and leaves a running one alone.
  // Without it, a full of an offline domain silently becomes a copy.
  const commandOpts = [
    '--noprogress',
    '--nocolor',
    '-d',
    domain,
    '-l',
    level,
    '-S',
  ];

  if (args.connect) {
    commandOpts.push('-U', args.connect);
  }

  if (args.socketfile) {
    commandOpts.push('-f', args.socketfile);
  }

  commandOpts.push('-o', '-');

  logger.info(`Streaming ${level} backup of ${domain} from ${stateDir}`);

  // The child writes the zip straight to our stdout file descriptor; it never
  // passes through Node.  Its log lines are filtered onto our stderr.
  const child = spawn(BACKUP, commandOpts, {
    cwd: stateDir,
    stdio: ['ignore', 'inherit', 'pipe'],
  });

  if (child.stderr) {
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (isShownLogLine(line, Boolean(args.verbose))) {
        process.stderr.write(`${line}\n`);
      }
    });
  }

  const code = await new Promise((resolve) => {
    child.on('error', (err) => {
      logger.error(`Backup for ${domain} failed to start: ${err.message}`);

      resolve(-1);
    });

    child.on('close', (exitCode) => resolve(exitCode));
  });

  if (code !== 0) {
    throw createError(
      `Backup for ${domain} failed with code ${code}`,
      ERR_BACKUP,
    );
  }

  // Keep the leftovers of a failed run for debugging; the next run clears
  // them.
  await clearLeftovers(stateDir, domain);
};

export { checkProduceArgs, isShownLogLine, performProduce };
