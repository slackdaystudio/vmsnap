import { describe, test, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

import {
  checkProduceArgs,
  isShownLogLine,
  performProduce,
} from '../../../libs/produce.js';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  mkdir: vi.fn(),
  readdir: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
}));

vi.mock('../../../vmsnap.js', () => ({
  ERR_BACKUP: 9,
  ERR_DOMAINS: 1,
  ERR_PARENT_MISMATCH: 11,
  ERR_INVALID_ARGS: 12,
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../../libs/virsh.js', () => ({
  domainExists: vi.fn(),
  findLeafCheckpoints: vi.fn(),
}));

vi.mock('../../../libs/general.js', () => ({
  createError: vi.fn((message, code) => {
    const err = new Error(message);
    err.code = code;
    return err;
  }),
}));

vi.mock('../../../libs/libnbdbackup.js', () => ({
  BACKUP: 'virtnbdbackup',
}));

const STATEDIR = '/var/lib/libvirt/vmsnap';

const makeChild = (exitCode, logLines = []) => {
  const child = new EventEmitter();

  child.stderr = new PassThrough();

  setImmediate(() => {
    child.stderr.end(logLines.map((l) => `${l}\n`).join(''));

    child.stderr.on('end', () => setImmediate(() => child.emit('close', exitCode)));
    child.stderr.resume();
  });

  return child;
};

describe('produce.js', () => {
  let childProcess, fs, virsh;

  beforeEach(async () => {
    vi.clearAllMocks();

    childProcess = await import('child_process');
    fs = await import('fs/promises');
    virsh = await import('../../../libs/virsh.js');

    virsh.domainExists.mockResolvedValue(true);
    fs.readdir.mockResolvedValue([]);
    childProcess.spawn.mockImplementation(() => makeChild(0));
  });

  describe('checkProduceArgs', () => {
    test('accepts a full without a parent', () => {
      expect(
        checkProduceArgs({ domains: 'vm1', level: 'full', statedir: STATEDIR }),
      ).toEqual({
        domain: 'vm1',
        level: 'full',
        parent: undefined,
        statedir: STATEDIR,
      });
    });

    test('accepts an incremental with a parent', () => {
      expect(
        checkProduceArgs({
          domains: 'vm1',
          level: 'inc',
          parent: 'virtnbdbackup.17',
          statedir: STATEDIR,
        }).parent,
      ).toBe('virtnbdbackup.17');
    });

    test.each([
      ['a glob', '*'],
      ['a list', 'vm1,vm2'],
      ['a path', '../vm1'],
      ['dots only', '..'],
      ['shell characters', 'vm1;id'],
      ['a newline', 'vm1\nvm2'],
      ['nothing', undefined],
    ])('refuses %s as the domain', (_, domains) => {
      expect(() =>
        checkProduceArgs({ domains, level: 'full', statedir: STATEDIR }),
      ).toThrow(expect.objectContaining({ code: 1 }));
    });

    test.each(['auto', 'diff', 'copy', undefined])(
      'refuses level %s',
      (level) => {
        expect(() =>
          checkProduceArgs({ domains: 'vm1', level, statedir: STATEDIR }),
        ).toThrow(expect.objectContaining({ code: 12 }));
      },
    );

    test.each([
      undefined,
      'virtnbdbackup.',
      'virtnbdbackup.1;id',
      'virtnbdbackup.1\n',
      'other.1',
    ])('refuses an incremental with parent %s', (parent) => {
      expect(() =>
        checkProduceArgs({
          domains: 'vm1',
          level: 'inc',
          parent,
          statedir: STATEDIR,
        }),
      ).toThrow(expect.objectContaining({ code: 12 }));
    });

    test('refuses a full with a parent', () => {
      expect(() =>
        checkProduceArgs({
          domains: 'vm1',
          level: 'full',
          parent: 'virtnbdbackup.1',
          statedir: STATEDIR,
        }),
      ).toThrow(expect.objectContaining({ code: 12 }));
    });

    test.each([undefined, 'relative/dir', true])(
      'refuses state directory %s',
      (statedir) => {
        expect(() =>
          checkProduceArgs({ domains: 'vm1', level: 'full', statedir }),
        ).toThrow(expect.objectContaining({ code: 12 }));
      },
    );
  });

  describe('isShownLogLine', () => {
    test.each([
      ['[2026-11-30 07:22:29] INFO root disk - backup [vda]:  Got 173 extents', false],
      ['[2026-11-30 07:22:29] DEBUG root disk - backup [vda]:  detail', false],
      ['[2026-11-30 07:22:29] WARNING fs fs - freeze [main]:  no agent', true],
      ['[2026-11-30 07:22:29] ERROR root disk - backup [vda]:  failed', true],
      ['[2026-11-30 07:22:29] CRITICAL root virtnbdbackup - main [main]:  boom', true],
      ['Traceback (most recent call last):', true],
      ['BrokenPipeError: [Errno 32] Broken pipe', true],
    ])('%s -> %s', (line, shown) => {
      expect(isShownLogLine(line, false)).toBe(shown);
    });

    test('shows every line with --verbose', () => {
      expect(
        isShownLogLine('[2026-11-30 07:22:29] INFO root x - y [main]:  z', true),
      ).toBe(true);
    });
  });

  describe('performProduce', () => {
    test('streams a full from the domain state directory', async () => {
      await performProduce({
        domains: 'vm1',
        level: 'full',
        statedir: STATEDIR,
      });

      expect(fs.mkdir).toHaveBeenCalledWith(`${STATEDIR}/vm1`, {
        recursive: true,
        mode: 0o700,
      });
      expect(virsh.findLeafCheckpoints).not.toHaveBeenCalled();
      expect(childProcess.spawn).toHaveBeenCalledWith(
        'virtnbdbackup',
        ['--noprogress', '--nocolor', '-d', 'vm1', '-l', 'full', '-S', '-o', '-'],
        { cwd: `${STATEDIR}/vm1`, stdio: ['ignore', 'inherit', 'pipe'] },
      );
    });

    test('clears leftovers but keeps the checkpoint state', async () => {
      fs.readdir.mockResolvedValue([
        'vm1.cpt',
        'checkpoints',
        'backup.full.11302026071922.log',
        'OVMF_CODE_4M.fd.virtnbdbackup.0',
        'vda.full.data.chksum',
      ]);

      await performProduce({
        domains: 'vm1',
        level: 'full',
        statedir: STATEDIR,
      });

      const leftovers = [
        `${STATEDIR}/vm1/backup.full.11302026071922.log`,
        `${STATEDIR}/vm1/OVMF_CODE_4M.fd.virtnbdbackup.0`,
        `${STATEDIR}/vm1/vda.full.data.chksum`,
      ];

      // Once before the run, once after it succeeded.
      expect(fs.rm.mock.calls.map(([path]) => path)).toEqual([
        ...leftovers,
        ...leftovers,
      ]);
      expect(fs.rm.mock.invocationCallOrder[0]).toBeLessThan(
        childProcess.spawn.mock.invocationCallOrder[0],
      );
    });

    test('passes the connection URI and socket file', async () => {
      await performProduce({
        domains: 'vm1',
        level: 'full',
        statedir: STATEDIR,
        connect: 'qemu:///system',
        socketfile: '/var/tmp/virtnbdbackup.sock',
      });

      expect(childProcess.spawn.mock.calls[0][1]).toEqual([
        '--noprogress',
        '--nocolor',
        '-d',
        'vm1',
        '-l',
        'full',
        '-S',
        '-U',
        'qemu:///system',
        '-f',
        '/var/tmp/virtnbdbackup.sock',
        '-o',
        '-',
      ]);
    });

    test('streams an incremental when the parent matches', async () => {
      fs.readFile.mockResolvedValue(
        JSON.stringify(['virtnbdbackup.0', 'virtnbdbackup.1']),
      );
      virsh.findLeafCheckpoints.mockResolvedValue(['virtnbdbackup.1']);

      await performProduce({
        domains: 'vm1',
        level: 'inc',
        parent: 'virtnbdbackup.1',
        statedir: STATEDIR,
      });

      expect(fs.readFile).toHaveBeenCalledWith(
        `${STATEDIR}/vm1/vm1.cpt`,
        'utf8',
      );
      expect(childProcess.spawn.mock.calls[0][1]).toContain('inc');
    });

    test.each([
      [
        'the state directory is ahead',
        ['virtnbdbackup.0', 'virtnbdbackup.1', 'virtnbdbackup.2'],
        ['virtnbdbackup.2'],
      ],
      [
        'libvirt is ahead',
        ['virtnbdbackup.0', 'virtnbdbackup.1'],
        ['virtnbdbackup.2'],
      ],
      ['the state directory is gone', null, ['virtnbdbackup.1']],
      ['libvirt has no checkpoints', ['virtnbdbackup.1'], []],
      [
        'libvirt has two leaves',
        ['virtnbdbackup.0', 'virtnbdbackup.1'],
        ['virtnbdbackup.1', 'other'],
      ],
    ])(
      'refuses an incremental when %s, before streaming',
      async (_, stateCheckpoints, leaves) => {
        if (stateCheckpoints === null) {
          fs.readFile.mockRejectedValue(new Error('ENOENT'));
        } else {
          fs.readFile.mockResolvedValue(JSON.stringify(stateCheckpoints));
        }
        virsh.findLeafCheckpoints.mockResolvedValue(leaves);

        await expect(
          performProduce({
            domains: 'vm1',
            level: 'inc',
            parent: 'virtnbdbackup.1',
            statedir: STATEDIR,
          }),
        ).rejects.toMatchObject({ code: 11 });

        expect(childProcess.spawn).not.toHaveBeenCalled();
        expect(fs.rm).not.toHaveBeenCalled();
      },
    );

    test('refuses an incremental when the checkpoint list is corrupt', async () => {
      fs.readFile.mockResolvedValue('{not json');
      virsh.findLeafCheckpoints.mockResolvedValue(['virtnbdbackup.1']);

      await expect(
        performProduce({
          domains: 'vm1',
          level: 'inc',
          parent: 'virtnbdbackup.1',
          statedir: STATEDIR,
        }),
      ).rejects.toMatchObject({ code: 11 });
    });

    test('refuses a domain that does not exist', async () => {
      virsh.domainExists.mockResolvedValue(false);

      await expect(
        performProduce({ domains: 'vm1', level: 'full', statedir: STATEDIR }),
      ).rejects.toMatchObject({ code: 1 });

      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(childProcess.spawn).not.toHaveBeenCalled();
    });

    test('fails with ERR_BACKUP when virtnbdbackup fails, keeping its leftovers', async () => {
      fs.readdir.mockResolvedValue(['vm1.cpt', 'backup.full.1.log']);
      childProcess.spawn.mockImplementation(() => makeChild(1));

      await expect(
        performProduce({ domains: 'vm1', level: 'full', statedir: STATEDIR }),
      ).rejects.toMatchObject({ code: 9 });

      // Only the clear before the run.
      expect(fs.rm).toHaveBeenCalledTimes(1);
    });

    test('shows only the virtnbdbackup log lines that need a reader', async () => {
      const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      childProcess.spawn.mockImplementation(() =>
        makeChild(0, [
          '[2026-11-30 07:22:29] INFO root virtnbdbackup - main [main]:  Backup level: [full]',
          '[2026-11-30 07:22:29] WARNING root virtnbdbackup - main [main]:  Emulated TPM device attached',
        ]),
      );

      await performProduce({ domains: 'vm1', level: 'full', statedir: STATEDIR });

      expect(write.mock.calls.map(([text]) => text)).toEqual([
        '[2026-11-30 07:22:29] WARNING root virtnbdbackup - main [main]:  Emulated TPM device attached\n',
      ]);

      write.mockRestore();
    });

    test('fails with ERR_BACKUP when virtnbdbackup does not start', async () => {
      childProcess.spawn.mockImplementation(() => {
        const child = new EventEmitter();

        setImmediate(() => child.emit('error', new Error('ENOENT')));

        return child;
      });

      await expect(
        performProduce({ domains: 'vm1', level: 'full', statedir: STATEDIR }),
      ).rejects.toMatchObject({ code: 9 });
    });
  });
});
