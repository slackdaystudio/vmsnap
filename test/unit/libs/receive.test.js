import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';

import {
  adler32,
  buildSourceCommand,
  checkReceiveArgs,
  performReceive,
  readStreamMetadata,
} from '../../../libs/receive.js';
import { logger } from '../../../vmsnap.js';

// Set failWrite.next to make the receiver's next stream file fail its first
// write, as a full disk would.
const failWrite = vi.hoisted(() => ({ next: false }));

vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal();
  const { Writable } = await import('stream');

  return {
    ...fs,
    createWriteStream: (...args) => {
      if (!failWrite.next) {
        return fs.createWriteStream(...args);
      }

      failWrite.next = false;

      return new Writable({
        write: (_chunk, _encoding, callback) =>
          callback(new Error('ENOSPC: no space left on device, write')),
      });
    },
  };
});

vi.mock('../../../vmsnap.js', () => ({
  ERR_DOMAINS: 1,
  ERR_OUTPUT_DIR: 2,
  ERR_MAIN: 3,
  ERR_REQS: 4,
  ERR_SCRUB: 5,
  ERR_TOO_MANY_COMMANDS: 7,
  ERR_INVALID_SCRUB_TYPE: 8,
  ERR_BACKUP: 9,
  ERR_GROUPBY: 10,
  ERR_PARENT_MISMATCH: 11,
  ERR_INVALID_ARGS: 12,
  asyncExec: vi.fn(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const hasTool = (tool) => {
  try {
    execFileSync('which', [tool], { stdio: 'ignore' });

    return true;
  } catch {
    return false;
  }
};

const HAS_ZIP_TOOLS = hasTool('zip') && hasTool('unzip');

const hex16 = (n) => n.toString(16).padStart(16, '0');

const STOP = `stop ${hex16(0)} ${hex16(0)}\r\n`;

/**
 * A virtnbdbackup data file: metadata frame, one data frame, stop frame.
 */
const dataFile = (meta, { stop = true } = {}) => {
  const json = JSON.stringify({
    virtualSize: 1048576,
    dataSize: 4,
    compressed: false,
    compressionMethod: 'lz4',
    diskName: 'vda',
    streamVersion: 2,
    ...meta,
  });

  return Buffer.from(
    `meta ${hex16(0)} ${hex16(json.length)}\r\n${json}\r\n` +
      `data ${hex16(0)} ${hex16(4)}\r\nabcd\r\n` +
      (stop ? STOP : ''),
  );
};

describe('receive.js', () => {
  let work;

  beforeEach(() => {
    vi.clearAllMocks();

    work = mkdtempSync(join(tmpdir(), 'vmsnap-receive-'));
  });

  afterEach(() => {
    vi.useRealTimers();

    rmSync(work, { recursive: true, force: true });
  });

  describe('buildSourceCommand', () => {
    const template = 'ssh lakepull@janus vmbackup {domain} {level} {parent}';

    test('fills in an incremental', () => {
      expect(
        buildSourceCommand(template, {
          domain: 'vm1',
          level: 'inc',
          parent: 'virtnbdbackup.3',
        }),
      ).toEqual([
        'ssh',
        'lakepull@janus',
        'vmbackup',
        'vm1',
        'inc',
        'virtnbdbackup.3',
      ]);
    });

    test('drops the parent of a full', () => {
      expect(
        buildSourceCommand(`  ${template}  `, { domain: 'vm1', level: 'full' }),
      ).toEqual(['ssh', 'lakepull@janus', 'vmbackup', 'vm1', 'full']);
    });
  });

  describe('checkReceiveArgs', () => {
    const args = {
      domains: 'vm1,vm2,vm1',
      output: '/lake/vms',
      source: 'cmd {domain} {level} {parent}',
      groupBy: 'month',
    };

    test('returns the domains once each', () => {
      expect(checkReceiveArgs(args)).toEqual(['vm1', 'vm2']);
    });

    test.each([['*'], ['vm*'], ['..'], ['vm1,../x'], [''], [undefined]])(
      'refuses domains %s',
      (domains) => {
        expect(() => checkReceiveArgs({ ...args, domains })).toThrow(
          expect.objectContaining({ code: 1 }),
        );
      },
    );

    test('needs an output directory', () => {
      expect(() => checkReceiveArgs({ ...args, output: undefined })).toThrow(
        expect.objectContaining({ code: 2 }),
      );
    });

    test.each([undefined, 'cmd {domain}', 'cmd {level}'])(
      'refuses source %s',
      (source) => {
        expect(() => checkReceiveArgs({ ...args, source })).toThrow(
          expect.objectContaining({ code: 12 }),
        );
      },
    );

    test('refuses an invalid groupBy', () => {
      expect(() => checkReceiveArgs({ ...args, groupBy: 'week' })).toThrow(
        expect.objectContaining({ code: 10 }),
      );
    });
  });

  describe('adler32', () => {
    // The definition, one byte at a time
    const reference = (buffer) => {
      let a = 1;
      let b = 0;

      for (const byte of buffer) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
      }

      return (b * 65536 + a) >>> 0;
    };

    test.each([
      ['', 1],
      ['Wikipedia', 300286872],
    ])('checksums %j', async (text, expected) => {
      const path = join(work, 'f');

      writeFileSync(path, text);

      expect(await adler32(path)).toBe(expected);
    });

    test('matches the definition across chunks', async () => {
      const buffer = Buffer.alloc(3 * (1 << 20) + 12345);

      for (let i = 0; i < buffer.length; i++) {
        buffer[i] = 255 - (i % 7);
      }

      const path = join(work, 'big');

      writeFileSync(path, buffer);

      expect(await adler32(path)).toBe(reference(buffer));
    });
  });

  describe('readStreamMetadata', () => {
    test('reads the metadata of a complete stream', async () => {
      const path = join(work, 'vda.full.data');

      writeFileSync(path, dataFile({ checkpointName: 'virtnbdbackup.0' }));

      expect(await readStreamMetadata(path)).toMatchObject({
        checkpointName: 'virtnbdbackup.0',
      });
    });

    test('refuses a stream without a stop frame', async () => {
      const path = join(work, 'vda.full.data');

      writeFileSync(path, dataFile({}, { stop: false }));

      await expect(readStreamMetadata(path)).rejects.toThrow('stop frame');
    });

    test('does not look for a stop frame in a compressed stream', async () => {
      const path = join(work, 'vda.full.data');

      writeFileSync(path, dataFile({ compressed: 1 }, { stop: false }));

      await expect(readStreamMetadata(path)).resolves.toMatchObject({
        compressed: 1,
      });
    });

    test.each([
      ['no metadata frame', Buffer.from('data 0 0\r\n'.padEnd(80, 'x'))],
      [
        'an oversized metadata frame',
        Buffer.from(`meta ${hex16(0)} ${hex16(1 << 20)}\r\n{}`),
      ],
    ])('refuses %s', async (_, content) => {
      const path = join(work, 'vda.full.data');

      writeFileSync(path, content);

      await expect(readStreamMetadata(path)).rejects.toThrow();
    });
  });

  describe.skipIf(!HAS_ZIP_TOOLS)('performReceive (real unzip)', () => {
    let output;
    let queue;
    let calls;
    let source;
    let step;

    // March 20 2024: monthly chain folder 2024-03, 19 days into the month.
    const CHAIN = 'vmsnap-backup-monthly-2024-03';

    const chainDir = () => join(output, 'vm1', CHAIN);

    /**
     * Builds a zip shaped like virtnbdbackup's stdout output.
     */
    const makeZip = ({
      checkpoints,
      level,
      parent = '',
      dataMeta = {},
      extra = (_dir) => {},
    }) => {
      const dir = mkdtempSync(join(work, 'zip-'));

      const latest = checkpoints[checkpoints.length - 1];

      const dataName =
        level === 'full' ? 'vda.full.data' : `vda.inc.${latest}.data`;

      writeFileSync(
        join(dir, dataName),
        dataFile({
          checkpointName: latest,
          parentCheckpoint: parent,
          incremental: level === 'inc',
          ...dataMeta,
        }),
      );
      writeFileSync(join(dir, `vmconfig.${latest}.xml`), '<domain/>');
      writeFileSync(join(dir, 'vm1.cpt'), JSON.stringify(checkpoints));
      mkdirSync(join(dir, 'checkpoints'));

      for (const c of checkpoints) {
        writeFileSync(join(dir, 'checkpoints', `${c}.xml`), `<checkpoint>${c}`);
      }

      extra(dir);

      const zipPath = `${dir}.zip`;

      execFileSync('zip', ['-qry', '-0', zipPath, '.'], { cwd: dir });

      return zipPath;
    };

    /**
     * Queues the source command's next answer: a zip on stdout (optional)
     * and an exit code.
     */
    const answer = (zipPath, code = 0) => {
      const dir = join(queue, String(++step).padStart(3, '0'));

      mkdirSync(dir);

      if (zipPath) {
        writeFileSync(join(dir, 'stream.zip'), readFileSync(zipPath));
      }

      writeFileSync(join(dir, 'code'), String(code));
    };

    const receive = (extra = {}) =>
      performReceive({
        domains: 'vm1',
        output,
        source: `sh ${source} {domain} {level} {parent}`,
        groupBy: 'month',
        ...extra,
      });

    const calls_ = () =>
      existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];

    const fullZip = () =>
      makeZip({ checkpoints: ['virtnbdbackup.0'], level: 'full' });

    const incZip = (n) =>
      makeZip({
        checkpoints: Array.from(
          { length: n + 1 },
          (_, i) => `virtnbdbackup.${i}`,
        ),
        level: 'inc',
        parent: `virtnbdbackup.${n - 1}`,
      });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2024-03-20T10:00:00Z'));

      output = join(work, 'out');
      queue = join(work, 'queue');
      calls = join(work, 'calls');
      source = join(work, 'source.sh');
      step = 0;

      mkdirSync(output);
      mkdirSync(queue);

      writeFileSync(
        source,
        [
          '#!/bin/sh',
          `echo "$*" >> "${calls}"`,
          `d="${queue}/$(ls "${queue}" | sort | head -1)"`,
          '[ -f "$d/stream.zip" ] && cat "$d/stream.zip"',
          'code=$(cat "$d/code")',
          'rm -rf "$d"',
          'exit "$code"',
        ].join('\n'),
      );
      chmodSync(source, 0o755);
    });

    test('starts a chain with a full and continues it with an incremental', async () => {
      answer(fullZip());

      await receive();

      expect(calls_()).toEqual(['vm1 full']);
      expect(readdirSync(chainDir()).sort()).toEqual([
        'checkpoints',
        'vda.full.data',
        'vda.full.data.chksum',
        'vm1.cpt',
        'vmconfig.virtnbdbackup.0.xml',
      ]);

      const chksum = readFileSync(
        join(chainDir(), 'vda.full.data.chksum'),
        'utf8',
      );

      expect(Number(chksum)).toBe(
        await adler32(join(chainDir(), 'vda.full.data')),
      );

      answer(incZip(1));

      await receive();

      expect(calls_()).toEqual(['vm1 full', 'vm1 inc virtnbdbackup.0']);
      expect(
        JSON.parse(readFileSync(join(chainDir(), 'vm1.cpt'), 'utf8')),
      ).toEqual(['virtnbdbackup.0', 'virtnbdbackup.1']);
      expect(
        existsSync(join(chainDir(), 'vda.inc.virtnbdbackup.1.data.chksum')),
      ).toBe(true);
      expect(readdirSync(join(chainDir(), 'checkpoints')).sort()).toEqual([
        'virtnbdbackup.0.xml',
        'virtnbdbackup.1.xml',
      ]);
      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);
    });

    test('takes a full at once when the producer refuses the parent', async () => {
      answer(fullZip());
      await receive();

      answer(null, 11);
      answer(fullZip());
      await receive();

      expect(calls_()).toEqual([
        'vm1 full',
        'vm1 inc virtnbdbackup.0',
        'vm1 full',
      ]);

      const entries = readdirSync(join(output, 'vm1')).sort();

      expect(entries).toHaveLength(2);
      expect(entries[0]).toBe(CHAIN);
      expect(entries[1]).toMatch(new RegExp(`^${CHAIN}\\.broken-\\d{14}$`));
      expect(existsSync(join(chainDir(), 'vda.full.data'))).toBe(true);
    });

    test('keeps the chain and takes a full next time after a failed stream', async () => {
      answer(fullZip());
      await receive();

      const before = readdirSync(chainDir()).sort();

      answer(null, 255);

      await expect(receive()).rejects.toMatchObject({ code: 9 });

      expect(readdirSync(chainDir()).sort()).toEqual(
        [...before, '.vmsnap-needs-full'].sort(),
      );
      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);

      answer(fullZip());
      await receive();

      expect(calls_()).toEqual([
        'vm1 full',
        'vm1 inc virtnbdbackup.0',
        'vm1 full',
      ]);
      expect(existsSync(join(chainDir(), '.vmsnap-needs-full'))).toBe(false);
      expect(readdirSync(join(output, 'vm1'))).toHaveLength(2);
    });

    test('refuses a cut stream even when the source exits 0', async () => {
      answer(fullZip());
      await receive();

      const zip = readFileSync(incZip(1));
      const cut = join(work, 'cut.zip');

      writeFileSync(cut, zip.subarray(0, zip.length - 100));
      answer(cut);

      await expect(receive()).rejects.toMatchObject({ code: 9 });

      expect(existsSync(join(chainDir(), 'vda.inc.virtnbdbackup.1.data'))).toBe(
        false,
      );
      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);
    });

    test.each([
      [
        'a quiet switch to a full',
        () =>
          makeZip({
            checkpoints: ['virtnbdbackup.0', 'virtnbdbackup.1'],
            level: 'inc',
            parent: 'virtnbdbackup.0',
            dataMeta: { incremental: false, parentCheckpoint: '' },
          }),
      ],
      [
        'the wrong parent',
        () =>
          makeZip({
            checkpoints: ['virtnbdbackup.0', 'virtnbdbackup.1'],
            level: 'inc',
            parent: 'virtnbdbackup.7',
          }),
      ],
      [
        'checkpoints that do not follow the chain',
        () =>
          makeZip({
            checkpoints: ['virtnbdbackup.5', 'virtnbdbackup.6'],
            level: 'inc',
            parent: 'virtnbdbackup.0',
          }),
      ],
      [
        'a data file without a stop frame',
        () =>
          makeZip({
            checkpoints: ['virtnbdbackup.0', 'virtnbdbackup.1'],
            level: 'inc',
            parent: 'virtnbdbackup.0',
            extra: (dir) =>
              writeFileSync(
                join(dir, 'vdb.inc.virtnbdbackup.1.data'),
                dataFile(
                  {
                    checkpointName: 'virtnbdbackup.1',
                    parentCheckpoint: 'virtnbdbackup.0',
                    incremental: true,
                  },
                  { stop: false },
                ),
              ),
          }),
      ],
      [
        'an unexpected folder',
        () =>
          makeZip({
            checkpoints: ['virtnbdbackup.0', 'virtnbdbackup.1'],
            level: 'inc',
            parent: 'virtnbdbackup.0',
            extra: (dir) => {
              mkdirSync(join(dir, 'etc'));
              writeFileSync(join(dir, 'etc', 'x'), 'x');
            },
          }),
      ],
      [
        'a symlink',
        () =>
          makeZip({
            checkpoints: ['virtnbdbackup.0', 'virtnbdbackup.1'],
            level: 'inc',
            parent: 'virtnbdbackup.0',
            extra: (dir) => symlinkSync('/etc/passwd', join(dir, 'evil')),
          }),
      ],
    ])('refuses an incremental with %s', async (_, build) => {
      answer(fullZip());
      await receive();

      const before = readdirSync(chainDir()).sort();

      answer(build());

      await expect(receive()).rejects.toMatchObject({ code: 9 });

      expect(readdirSync(chainDir()).sort()).toEqual(
        [...before, '.vmsnap-needs-full'].sort(),
      );
      expect(existsSync(join(chainDir(), 'evil'))).toBe(false);
      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);
    });

    test('blames a failed write on the stream file, not the source', async () => {
      answer(fullZip());
      await receive();

      const before = readdirSync(chainDir()).sort();

      answer(incZip(1));
      failWrite.next = true;

      await expect(receive()).rejects.toMatchObject({ code: 9 });

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Receiving vm1 failed: Writing the stream to \S+stream\.zip failed: ENOSPC/,
        ),
      );
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.stringContaining('source command'),
      );
      expect(readdirSync(chainDir()).sort()).toEqual(
        [...before, '.vmsnap-needs-full'].sort(),
      );
      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);
    });

    test('says when the source command cannot start', async () => {
      await expect(
        receive({ source: `${join(work, 'missing')} {domain} {level}` }),
      ).rejects.toMatchObject({ code: 9 });

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Receiving vm1 failed: The source command could not start: .*ENOENT/,
        ),
      );
    });

    test('names the signal that ended the source command', async () => {
      const killed = join(work, 'killed.sh');

      writeFileSync(killed, 'kill -TERM $$\n');

      await expect(
        receive({ source: `sh ${killed} {domain} {level}` }),
      ).rejects.toMatchObject({ code: 9 });

      expect(logger.error).toHaveBeenCalledWith(
        'Receiving vm1 failed: The source command was ended by SIGTERM',
      );
    });

    test('clears staging folders a killed run left behind', async () => {
      mkdirSync(join(output, 'vm1', '.vmsnap-staging-1234'), {
        recursive: true,
      });

      answer(fullZip());
      await receive();

      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);
    });

    test('refuses a new chain with a different groupBy than the existing ones', async () => {
      mkdirSync(join(output, 'vm1', 'vmsnap-backup-yearly-2024'), {
        recursive: true,
      });

      await expect(receive()).rejects.toMatchObject({ code: 10 });

      expect(calls_()).toEqual([]);
    });

    test('prunes the previous period and its broken chains', async () => {
      const previous = join(output, 'vm1', 'vmsnap-backup-monthly-2024-02');

      mkdirSync(previous, { recursive: true });
      mkdirSync(`${previous}.broken-20240210000000`);

      answer(fullZip());
      await receive({ prune: true });

      expect(readdirSync(join(output, 'vm1'))).toEqual([CHAIN]);
    });

    test('keeps going after a failed domain and reports it', async () => {
      answer(null, 1);
      answer(fullZip());

      await expect(receive({ domains: 'vm0,vm1' })).rejects.toMatchObject({
        code: 9,
        message: 'Receiving failed for: vm0',
      });

      expect(existsSync(join(chainDir(), 'vda.full.data'))).toBe(true);
    });
  });
});
