import { createWriteStream, promises as fspromises } from 'fs';
import { assertIsError } from '../../__tests__/testUtils/test_utils';
import { DryMongoBinary } from '../DryMongoBinary';
import { DownloadError, Md5CheckFailedError } from '../errors';
import { MongoBinaryOpts } from '../MongoBinary';
import MongoBinaryDownload from '../MongoBinaryDownload';
import MongoBinaryDownloadUrl from '../MongoBinaryDownloadUrl';
import { envName, ResolveConfigVariables } from '../resolveConfig';
import * as utils from '../utils';
import * as path from 'path';
import * as yazl from 'yazl';
import { pack } from 'tar-stream';
import { createGzip } from 'zlib';
import https from 'https';
import http from 'http';

describe('MongoBinaryDownload', () => {
  let originalTTY: boolean = false;

  beforeAll(() => {
    originalTTY = process.stdout.isTTY;
  });

  afterEach(() => {
    delete process.env[envName(ResolveConfigVariables.MD5_CHECK)];
    process.stdout.isTTY = originalTTY;
    jest.restoreAllMocks();
  });

  it('checkMD5 attribute can be set via constructor parameter', () => {
    expect(new MongoBinaryDownload({ checkMD5: true, downloadDir: '/' }).binaryOpts.checkMD5).toBe(
      true
    );
    expect(new MongoBinaryDownload({ checkMD5: false, downloadDir: '/' }).binaryOpts.checkMD5).toBe(
      false
    );
  });

  it('"checkMD5" should be disabled when config option is "false" and if config options is "true" it should be enabled', () => {
    process.env[envName(ResolveConfigVariables.MD5_CHECK)] = '0';
    expect(new MongoBinaryDownload({ downloadDir: '/' }).binaryOpts.checkMD5).toBe(false);
    process.env[envName(ResolveConfigVariables.MD5_CHECK)] = '1';
    expect(new MongoBinaryDownload({ downloadDir: '/' }).binaryOpts.checkMD5).toBe(true);
  });

  it('should use direct download', async () => {
    process.env['yarn_https-proxy'] = '';
    process.env['yarn_proxy'] = '';
    process.env['npm_config_https-proxy'] = '';
    process.env['npm_config_proxy'] = '';
    process.env['https_proxy'] = '';
    process.env['http_proxy'] = '';

    const du = new MongoBinaryDownload({ downloadDir: '/' });
    jest.spyOn(du, 'httpDownload').mockResolvedValue('/tmp/someFile.tgz');
    jest.spyOn(utils, 'pathExists').mockResolvedValue(false);

    await du.download('https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-7.0.4.tgz');
    expect(du.httpDownload).toHaveBeenCalledTimes(1);
    const callArg1 = (
      (du.httpDownload as jest.Mock).mock.calls[0] as Parameters<
        MongoBinaryDownload['httpDownload']
      >
    )[1];
    expect(callArg1.agent).toBeUndefined();
  });

  it('should skip download if binary tar exists', async () => {
    const du = new MongoBinaryDownload({ downloadDir: '/' });
    jest.spyOn(du, 'httpDownload').mockResolvedValue('/tmp/someFile.tgz');
    jest.spyOn(utils, 'pathExists').mockResolvedValue(true);

    await du.download('https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-7.0.4.tgz');

    expect(du.httpDownload).not.toHaveBeenCalled();
  });

  it('should pick up proxy from env vars', async () => {
    process.env['yarn_https-proxy'] = 'http://user:pass@proxy:8080';

    const du = new MongoBinaryDownload({ downloadDir: '/' });
    jest.spyOn(du, 'httpDownload').mockResolvedValue('/tmp/someFile.tgz');
    jest.spyOn(utils, 'pathExists').mockResolvedValue(false);

    await du.download('https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-7.0.4.tgz');
    expect(du.httpDownload).toHaveBeenCalledTimes(1);
    const callArg1 = (
      (du.httpDownload as jest.Mock).mock.calls[0] as Parameters<
        MongoBinaryDownload['httpDownload']
      >
    )[1];
    utils.assertion(
      !utils.isNullOrUndefined(callArg1.agent),
      new Error('Expected "callArg1.agent" to be defined')
    );
    // @ts-expect-error because "proxy" if soft-private
    expect(callArg1.agent.proxy.href).toBe('http://user:pass@proxy:8080/');
  });

  it('makeMD5check returns true if md5 of downloaded mongoDBArchive is the same as in the reference result', async () => {
    const someMd5 = 'md5';
    const mongoDBArchivePath = '/some/path';
    const fileWithReferenceMd5 = '/another/path';

    jest.spyOn(fspromises, 'readFile').mockResolvedValueOnce(`${someMd5} fileName`);
    jest.spyOn(utils, 'md5FromFile').mockResolvedValueOnce(someMd5);
    jest.spyOn(fspromises, 'unlink').mockResolvedValue(void 0);

    const du = new MongoBinaryDownload({ downloadDir: '/', checkMD5: true });
    jest.spyOn(du, 'download').mockResolvedValue(fileWithReferenceMd5);
    const urlToMongoDBArchivePath = 'some-url';
    const res = await du.makeMD5check(urlToMongoDBArchivePath, mongoDBArchivePath);

    expect(res).toBe(true);
    expect(du.download).toHaveBeenCalledWith(urlToMongoDBArchivePath);
    expect(fspromises.readFile).toHaveBeenCalledWith(fileWithReferenceMd5);
    expect(fspromises.unlink).toHaveBeenCalledTimes(1);
    expect(utils.md5FromFile).toHaveBeenCalledWith(mongoDBArchivePath);
  });

  it('makeMD5check throws an error if md5 of downloaded mongoDBArchive is NOT the same as in the reference result', async () => {
    jest.spyOn(fspromises, 'readFile').mockResolvedValueOnce(`someMD5 fileName`);
    jest.spyOn(utils, 'md5FromFile').mockResolvedValueOnce('anotherMD5');

    const du = new MongoBinaryDownload({ downloadDir: '/', checkMD5: true });
    jest.spyOn(du, 'download').mockResolvedValue('');

    try {
      await du.makeMD5check('', '');
      fail('Expected "makeMD5check" to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(Md5CheckFailedError);
      expect(JSON.stringify(err)).toMatchSnapshot(); // this is to test all the custom values on the error
    }
  });

  it('false value of checkMD5 attribute disables makeMD5check validation', async () => {
    jest.spyOn(fspromises, 'readFile').mockResolvedValueOnce(`someMD5 fileName`);
    jest.spyOn(utils, 'md5FromFile').mockResolvedValueOnce('anotherMD5');

    const du = new MongoBinaryDownload({ downloadDir: '/', checkMD5: false });
    const result = await du.makeMD5check('', '');
    expect(result).toEqual(undefined);
  });

  it('should return the correct path to binary name (getPath)', async () => {
    const downloadDir = '/path/to/downloadDir';
    jest.spyOn(DryMongoBinary, 'generateOptions').mockResolvedValue({
      arch: 'x64',
      version: '7.0.0',
      downloadDir: downloadDir,
      systemBinary: '',
      os: {
        os: 'linux',
        dist: 'ubuntu',
        release: '14',
      },
      platform: 'linux',
    });

    const du = new MongoBinaryDownload({ downloadDir });

    // @ts-expect-error because "getPath" is "protected"
    const path = await du.getPath();
    expect(path).toEqual(`${downloadDir}/mongod-x64-ubuntu-7.0.0`);
  });

  it('should print the download progress (printDownloadProgress)', () => {
    const version = '7.0.1';
    process.stdout.isTTY = false;
    jest.spyOn(console, 'log').mockImplementation(() => void 0);
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const du = new MongoBinaryDownload({
      downloadDir: '/',
      checkMD5: false,
      version,
      platform: 'linux',
    });
    expect(du.dlProgress.current).toBe(0);
    du.dlProgress.length = 5242880;
    du.dlProgress.totalMb = Math.round((du.dlProgress.length / 1048576) * 10) / 10;

    du.printDownloadProgress({ length: 1048576 });
    expect(console.log).toHaveBeenCalledWith(
      `Downloading MongoDB "${version}": 20% (1mb / ${du.dlProgress.totalMb}mb)\r`
    );
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(process.stdout.write).not.toHaveBeenCalled();

    du.printDownloadProgress({ length: 10 });
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(process.stdout.write).not.toHaveBeenCalled();
    expect(du.dlProgress.current).toBe(1048576 + 10);

    du.isTTY = true;
    du.printDownloadProgress({ length: 0 }, true);
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(process.stdout.write).toHaveBeenCalledWith(
      // its still "20" and "1" because of rounding
      `Downloading MongoDB "${version}": 20% (1mb / ${du.dlProgress.totalMb}mb)\r`
    );
    expect(process.stdout.write).toHaveBeenCalledTimes(2); // once for clearing the line and once for the actual line
  });

  it('should directly return the path if already exists', async () => {
    const binaryPath = '/path/to/binary';
    jest.spyOn(utils, 'pathExists').mockResolvedValue(true);

    const du = new MongoBinaryDownload({ downloadDir: '/' });
    jest
      .spyOn(du, 'startDownload')
      .mockImplementation(() => fail('Expected this function not to be called'));
    // @ts-expect-error because "getPath" is "protected"
    jest.spyOn(du, 'getPath').mockResolvedValue(binaryPath);

    const returnValue = await du.getMongodPath();
    expect(returnValue).toEqual(binaryPath);
    expect(du.startDownload).not.toHaveBeenCalled();
    expect(
      // @ts-expect-error because "getPath" is "protected"
      du.getPath
    ).toHaveBeenCalledTimes(1);
  });

  it('should return the mongodb archive path (startDownload)', async () => {
    const downloadUrl = 'https://fastdl.mongodb.org/linux/mongod-something-something.tgz';
    const archivePath = '/path/to/archive.tgz';
    jest.spyOn(utils, 'mkdir').mockResolvedValue(void 0);
    jest.spyOn(fspromises, 'access').mockResolvedValue(void 0);
    jest.spyOn(MongoBinaryDownloadUrl.prototype, 'getDownloadUrl').mockResolvedValue(downloadUrl);

    const du = new MongoBinaryDownload({ downloadDir: '/' });
    jest.spyOn(du, 'download').mockResolvedValue(archivePath); // mocking to not actually download a binary
    jest.spyOn(du, 'makeMD5check').mockResolvedValue(true); // mocking because archive path does not exist to be tested

    const returnValue = await du.startDownload();
    expect(returnValue).toEqual(archivePath);
    expect(du.makeMD5check).toHaveBeenCalledWith(`${downloadUrl}.md5`, archivePath);
    expect(du.download).toHaveBeenCalledWith(downloadUrl);
  });

  it('should return the mongodb archive path (startDownload)', async () => {
    const customError = new Error('custom fs error');
    jest.spyOn(utils, 'mkdir').mockResolvedValue(void 0);
    jest.spyOn(fspromises, 'access').mockRejectedValue(customError);
    jest.spyOn(console, 'error').mockImplementation(() => void 0);

    const du = new MongoBinaryDownload({ downloadDir: '/' });

    try {
      await du.startDownload();
      fail('Expected "startDownload" to fail');
    } catch (err) {
      assertIsError(err);
      expect(err.message).toEqual(customError.message);
      expect(console.error).toHaveBeenCalledTimes(1);
    }
  });

  it('should passthrough options to MongoBinaryDownloadUrl', async () => {
    const options: MongoBinaryOpts = {
      arch: 'x64',
      downloadDir: '/path/to/somewhere',
      os: {
        os: 'linux',
        dist: 'custom',
        release: '100.0',
      },
      version: '7.0.0',
    };
    const mbd = new MongoBinaryDownload(options);
    jest.spyOn(DryMongoBinary, 'generateOptions');
    // @ts-expect-error "getPath" is protected
    const path = await mbd.getPath();
    expect(DryMongoBinary.generateOptions).toHaveBeenCalledWith(expect.objectContaining(options));
    expect(path).toMatchSnapshot();
  });

  describe('extract()', () => {
    let tmpdir: string;

    beforeEach(async () => {
      tmpdir = await utils.createTmpDir('mongo-mem-test-extract-');
    });
    afterEach(async () => {
      await utils.removeDir(tmpdir);
    });

    it('should extract zip archives', async () => {
      const zipPath = path.join(tmpdir, 'archive.zip');
      const outPath = path.join(tmpdir, 'binary.exe');
      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir: path.join(outPath, 'downloadDir'),
        os: {
          os: 'linux',
          dist: 'custom',
          release: '100.0',
        },
        version: '7.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      // @ts-expect-error "getPath" is "protected"
      jest.spyOn(mbd, 'getPath').mockResolvedValue(outPath);

      // prepare the archive
      await new Promise<void>((res, rej) => {
        const zipfile = new yazl.ZipFile();
        const writeStream = createWriteStream(zipPath);
        writeStream.once('close', () => res());
        writeStream.once('error', rej);
        zipfile.outputStream.once('error', rej);
        zipfile.outputStream.pipe(writeStream);

        const rootdir = 'mongodb-platform-arch-platform-version/';

        zipfile.addBuffer(Buffer.from('main exec'), rootdir + 'bin/mongod.exe'); // add the mongod exectueable that will only be extracted
        zipfile.addBuffer(Buffer.from('some dll'), rootdir + 'bin/some.dll'); // add the a random dll, should not be extracted
        zipfile.addBuffer(Buffer.from('random1'), rootdir + 'bin/random1'); // add the a random random file in "bin/" to be sure it is not extracted
        zipfile.addBuffer(Buffer.from('random2'), rootdir + 'random2'); // add the a random random file in "/" to be sure it is not extracted

        zipfile.end();
      });

      // actually test the extraction of the archive
      const binaryFile = await mbd.extract(zipPath);

      expect(binaryFile).toBeTruthy();
      expect(binaryFile.includes('binary.exe')).toBeTruthy();

      const outPathStat = await utils.statPath(outPath);
      expect(outPathStat).toBeTruthy();
      utils.assertion(!utils.isNullOrUndefined(outPathStat)); // checked above, for typescript
      expect(outPathStat.isFile()).toBeTruthy();

      expect((await fspromises.readFile(outPath)).toString()).toMatchSnapshot();

      const checksumContent = (await fspromises.readFile(`${outPath}.md5`)).toString();
      expect(checksumContent).toEqual(
        `${await utils.md5FromFile(outPath)} *${path.basename(outPath)}\n`
      );
    });

    it('should extract tar.gz archives', async () => {
      const tarPath = path.join(tmpdir, 'archive.tgz');
      const outPath = path.join(tmpdir, 'binary');
      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir: path.join(outPath, 'downloadDir'),
        os: {
          os: 'linux',
          dist: 'custom',
          release: '100.0',
        },
        version: '7.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      // @ts-expect-error "getPath" is "protected"
      jest.spyOn(mbd, 'getPath').mockResolvedValue(outPath);

      // prepare the archive
      await new Promise<void>((res, rej) => {
        const tarPack = pack();
        const gzipStream = createGzip();
        const writeStream = createWriteStream(tarPath);
        writeStream.once('close', () => res());
        writeStream.once('error', rej);
        gzipStream.once('error', rej);
        tarPack.once('error', rej);
        tarPack.pipe(gzipStream);
        gzipStream.pipe(writeStream);

        const rootdir = 'mongodb-platform-arch-platform-version/';

        tarPack.entry({ name: rootdir + 'bin/mongod' }, 'main exec'); // add the mongod exectueable that will only be extracted
        tarPack.entry({ name: rootdir + 'bin/random1' }, 'random1'); // add the a random random file in "bin/" to be sure it is not extracted
        tarPack.entry({ name: rootdir + 'random2' }, 'random2'); // add the a random random file in "/" to be sure it is not extracted

        tarPack.finalize();
      });

      // actually test the extraction of the archive
      const binaryFile = await mbd.extract(tarPath);

      expect(binaryFile).toBeTruthy();
      expect(binaryFile.includes('binary')).toBeTruthy();

      const outPathStat = await utils.statPath(outPath);
      expect(outPathStat).toBeTruthy();
      utils.assertion(!utils.isNullOrUndefined(outPathStat)); // checked above, for typescript
      expect(outPathStat.isFile()).toBeTruthy();

      expect((await fspromises.readFile(outPath)).toString()).toMatchSnapshot();

      const checksumContent = (await fspromises.readFile(`${outPath}.md5`)).toString();
      expect(checksumContent).toEqual(
        `${await utils.md5FromFile(outPath)} *${path.basename(outPath)}\n`
      );
    });

    it('should throw if the written binary does not match what was extracted from the archive', async () => {
      const zipPath = path.join(tmpdir, 'archive.zip');
      const outPath = path.join(tmpdir, 'binary.exe');
      const mbd = new MongoBinaryDownload({ downloadDir: tmpdir, version: '7.0.0' });
      // @ts-expect-error "getPath" is "protected"
      jest.spyOn(mbd, 'getPath').mockResolvedValue(outPath);

      await new Promise<void>((res, rej) => {
        const zipfile = new yazl.ZipFile();
        const writeStream = createWriteStream(zipPath);
        writeStream.once('close', () => res());
        writeStream.once('error', rej);
        zipfile.outputStream.once('error', rej);
        zipfile.outputStream.pipe(writeStream);
        zipfile.addBuffer(
          Buffer.from('main exec'),
          'mongodb-platform-arch-platform-version/bin/mongod.exe'
        );
        zipfile.end();
      });

      // stand in for a write that did not land the same bytes the archive held
      jest.spyOn(utils, 'md5FromFile').mockResolvedValue('0123456789abcdef0123456789abcdef');

      await expect(mbd.extract(zipPath)).rejects.toThrow(/does not match what was extracted/);
      // the sidecar must not be created for a binary that failed verification
      expect(await utils.pathExists(`${outPath}.md5`)).toStrictEqual(false);
    });

    // Regression tests for write failures during extraction. Previously the write stream was piped
    // without anything awaiting or handling it, so a failed write surfaced as an unhandled stream
    // error and left the extraction pending forever instead of failing it.
    describe('write failures', () => {
      const payload = Buffer.alloc(1024 * 1024, 'a');
      const filter = (file: string) => /(?:bin\/(?:mongod(?:\.exe)?))$/i.test(file);

      /** A directory cannot be opened as a write target, so the extracting write fails on open */
      async function unwritableTarget(): Promise<string> {
        const target = path.join(tmpdir, 'blocking-dir');
        await utils.mkdir(target);

        return target;
      }

      it('should reject when the binary from a zip archive cannot be written', async () => {
        const zipPath = path.join(tmpdir, 'archive.zip');
        const outPath = await unwritableTarget();
        const mbd = new MongoBinaryDownload({ downloadDir: tmpdir, version: '7.0.0' });

        await new Promise<void>((res, rej) => {
          const zipfile = new yazl.ZipFile();
          const writeStream = createWriteStream(zipPath);
          writeStream.once('close', () => res());
          writeStream.once('error', rej);
          zipfile.outputStream.once('error', rej);
          zipfile.outputStream.pipe(writeStream);
          zipfile.addBuffer(payload, 'mongodb-platform-arch-platform-version/bin/mongod.exe');
          zipfile.end();
        });

        await expect(mbd.extractZip(zipPath, outPath, filter)).rejects.toThrow(/EISDIR/);
      });

      it('should reject when the binary from a tar.gz archive cannot be written', async () => {
        const tarPath = path.join(tmpdir, 'archive.tgz');
        const outPath = await unwritableTarget();
        const mbd = new MongoBinaryDownload({ downloadDir: tmpdir, version: '7.0.0' });

        await new Promise<void>((res, rej) => {
          const tarPack = pack();
          const gzipStream = createGzip();
          const writeStream = createWriteStream(tarPath);
          writeStream.once('close', () => res());
          writeStream.once('error', rej);
          gzipStream.once('error', rej);
          tarPack.once('error', rej);
          tarPack.pipe(gzipStream);
          gzipStream.pipe(writeStream);
          tarPack.entry({ name: 'mongodb-platform-arch-platform-version/bin/mongod' }, payload);
          tarPack.finalize();
        });

        await expect(mbd.extractTarGz(tarPath, outPath, filter)).rejects.toThrow(/EISDIR/);
      });
    });
  });

  describe('should download correctly https', () => {
    jest.setTimeout(15000);

    let tmpdir: string;
    let server: https.Server;

    let key: string;
    let cert: string;

    let resume_before: any;
    let strict_ssl_before: string | undefined;
    let proxy_before: Map<string, string | undefined>;

    const proxyEnvNames = [
      'yarn_https-proxy',
      'yarn_proxy',
      'npm_config_https-proxy',
      'npm_config_proxy',
      'https_proxy',
      'http_proxy',
      'HTTPS_PROXY',
      'HTTP_PROXY',
    ];
    const totalBytes = 1024 * 10;

    beforeAll(async () => {
      const certPath = path.resolve(__dirname, 'localhost');

      // the certificate is only for localhost and only for testing
      key = await fspromises.readFile(path.resolve(certPath, './private-key.key'), 'utf-8');
      cert = await fspromises.readFile(path.resolve(certPath, './certificate.crt'), 'utf-8');

      resume_before = process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)];
      strict_ssl_before = process.env[envName(ResolveConfigVariables.STRICT_SSL)];
      proxy_before = new Map(proxyEnvNames.map((name) => [name, process.env[name]]));
    });

    beforeEach(async () => {
      tmpdir = await utils.createTmpDir('mongo-mem-test-download-');

      delete process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)];
      delete process.env[envName(ResolveConfigVariables.STRICT_SSL)];
      proxyEnvNames.forEach((name) => delete process.env[name]);
    });
    afterEach(async () => {
      await utils.removeDir(tmpdir);

      if (server) {
        await new Promise((res) => {
          server.close(res);
        });
      }

      jest.restoreAllMocks();
    });

    afterAll(() => {
      process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)] = resume_before;
      process.env[envName(ResolveConfigVariables.STRICT_SSL)] = strict_ssl_before;

      proxy_before.forEach((value, name) => {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      });
    });

    async function createTestServer(
      interruptAfter?: number,
      timeoutFirstRequest?: boolean,
      statusCode?: number,
      interruptEveryRequest: boolean = false,
      ignoreRange: boolean = false,
      dropBodyOfRequest?: number
    ) {
      let isFirstRequest = true;
      let requestCount = 0;

      const builder = https.createServer(
        {
          key,
          cert,
        },
        (req, res) => {
          if (!req.url?.endsWith('/archive.tgz')) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Invalid Path ${req.url}` }));

            return;
          }

          requestCount += 1;

          // ignore "Range" and close the connection before sending any of the body
          if (requestCount === dropBodyOfRequest) {
            res.writeHead(200, {
              'Content-Type': 'application/gzip',
              'Content-Length': totalBytes,
            });
            res.flushHeaders();
            setTimeout(() => res.destroy(), 50);

            return;
          }

          let toSendBytes = totalBytes;
          let rangeStart = 0;

          if (req.headers.range && !ignoreRange) {
            rangeStart = parseInt(req.headers.range.match(/bytes=(\d+)-/)?.[1] ?? '0');
            toSendBytes = totalBytes - rangeStart;
          }

          if (statusCode) {
            res.writeHead(403, {
              'Content-Type': 'application/xml',
            });

            res.end();

            return;
          }

          if (rangeStart >= totalBytes) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalBytes}` });
            res.end();

            return;
          }

          res.writeHead(rangeStart > 0 ? 206 : 200, {
            'Content-Type': 'application/gzip',
            'Content-Length': toSendBytes,
            'Accept-Ranges': 'bytes',
            ...(rangeStart > 0
              ? { 'Content-Range': `bytes ${rangeStart}-${totalBytes - 1}/${totalBytes}` }
              : {}),
          });

          // Dont send any other data, this will invoke the stalling callback on the client
          if (isFirstRequest && timeoutFirstRequest) {
            // This branch is meant to have the client trigger a "ETIMEDOUT" (via "socket.timeout") instead of the server giving a "socket hangup" / "ECONNRESET"
            res.flushHeaders();

            // But to not leave it as a potential dangling handle, we should destroy the response after some time
            setTimeout(() => res.destroy(), 15000).unref();

            isFirstRequest = false;

            return;
          }

          const buffer = genBuffer(toSendBytes, rangeStart);

          if (interruptAfter && (interruptEveryRequest || (isFirstRequest && !req.headers.range))) {
            isFirstRequest = false;
            // only partially sending data and then ending will result in a error "aborted" with code "ECONNRESET"
            const socket = res.socket;
            res.end(buffer.slice(0, interruptAfter));
            setTimeout(() => {
              socket?.destroy();
            }, 10);

            return;
          }

          isFirstRequest = false;

          res.end(buffer);
        }
      );

      server = await new Promise<https.Server>((resolve) => {
        const s = builder.listen(0, () => resolve(s));
      });

      const address = server.address();
      utils.assertion(address !== null && typeof address !== 'string');

      return `https://localhost:${address.port}`;
    }

    /** Generate 4 bytes 00, then 4 bytes FF until "toGen" */
    function genBuffer(toGen: number, offset: number) {
      const buffer = Buffer.alloc(toGen);

      for (let i = 0; i < toGen; i++) {
        const byteId = offset + i;

        if (byteId % 8 < 4) {
          buffer.writeUInt8(0, i);
        } else {
          buffer.writeUInt8(255, i);
        }
      }

      return buffer;
    }

    it('should download correctly and fully', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer();

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/1/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        1,
        0,
        5000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });

    it('should download interrupt and resume (aborted / ECONNRESET)', async () => {
      process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)] = 'true';

      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer(totalBytes / 2);

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/2/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        2,
        0,
        5000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });

    it('should restart the download if the server ignores "Range" on resume', async () => {
      process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)] = 'true';

      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer(totalBytes / 2, undefined, undefined, undefined, true);

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/6/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        2,
        0,
        5000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });

    it('should not reuse "Range" if the partial file got emptied by the previous attempt', async () => {
      process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)] = 'true';

      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer(
        totalBytes / 2,
        undefined,
        undefined,
        undefined,
        false,
        2
      );

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/7/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        3,
        0,
        5000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });

    it('should not reuse "Range" after status 416', async () => {
      process.env[envName(ResolveConfigVariables.RESUME_DOWNLOAD)] = 'true';

      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer();

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      // nothing is left to resume, so the server answers "416"
      await fspromises.writeFile(tmpfile, genBuffer(totalBytes, 0));

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/8/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        2,
        0,
        5000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });

    it('should download retry after stalling (ETIMEDOUT)', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer(undefined, true);

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/3/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        2,
        0,
        10000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });

    it('should error of repeated retry errors (aborted & ECONNRESET)', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer(10, undefined, undefined, true);

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      try {
        await mbd.httpDownload(
          new URL(baseurl + '/4/archive.tgz'),
          {
            rejectUnauthorized: false,
          },
          outfile,
          tmpfile,
          2,
          0,
          5000
        );
      } catch (err) {
        expect(err).toBeInstanceOf(DownloadError);
        assertIsError(err);
        // replace to consistent port, as the test server uses a dynamic port
        expect(JSON.stringify(err).replace(baseurl, 'https://localhost:5000')).toMatchSnapshot();
      }
    });

    it('should error on 403 without retrying', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer(undefined, undefined, 403);

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      try {
        await mbd.httpDownload(
          new URL(baseurl + '/5/archive.tgz'),
          {
            rejectUnauthorized: false,
          },
          outfile,
          tmpfile,
          3,
          0,
          5000
        );
      } catch (err) {
        expect(err).toBeInstanceOf(DownloadError);
        expect(err).toHaveProperty('attempts', 1);
        assertIsError(err);
        // replace to consistent port, as the test server uses a dynamic port
        expect(JSON.stringify(err).replace(baseurl, 'https://localhost:5000')).toMatchSnapshot();
      }
    });

    describe('Certificate validation', () => {
      async function createDownload() {
        jest.spyOn(console, 'log').mockImplementation(() => void 0);
        const baseurl = await createTestServer();
        const downloadDir = path.join(tmpdir, 'downloadDir');

        await utils.mkdir(downloadDir);

        const mbd = new MongoBinaryDownload({ downloadDir, version: '8.0.0' });
        mbd.isTTY = false;

        return {
          mbd,
          outfile: path.join(downloadDir, 'archive.tgz'),
          url: baseurl + '/certificate/archive.tgz',
        };
      }

      it('should validate and reject certificates by default', async () => {
        const { mbd, url } = await createDownload();

        await expect(mbd.download(url)).rejects.toHaveProperty(
          'code',
          expect.stringMatching(
            /^(?:CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_)/
          )
        );
      });

      it('should validate and reject certificates when explicitly enabled', async () => {
        process.env[envName(ResolveConfigVariables.STRICT_SSL)] = 'true';
        const { mbd, url } = await createDownload();

        await expect(mbd.download(url)).rejects.toHaveProperty(
          'code',
          expect.stringMatching(
            /^(?:CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_)/
          )
        );
      });

      it('should not reject invalid or self-signed certificates when disabled', async () => {
        process.env[envName(ResolveConfigVariables.STRICT_SSL)] = 'false';
        const { mbd, outfile, url } = await createDownload();

        await expect(mbd.download(url)).resolves.toStrictEqual(outfile);
      });
    });
  });

  describe('should download correctly http', () => {
    let tmpdir: string;
    let server: http.Server;

    const totalBytes = 1024 * 10;

    let originalUseHttp: any;

    beforeAll(async () => {
      originalUseHttp = process.env[envName(ResolveConfigVariables.USE_HTTP)];
    });

    beforeEach(async () => {
      tmpdir = await utils.createTmpDir('mongo-mem-test-download-');

      process.env[envName(ResolveConfigVariables.USE_HTTP)] = 'true';
    });
    afterEach(async () => {
      await utils.removeDir(tmpdir);

      if (server) {
        await new Promise((res) => {
          server.close(res);
        });
      }

      jest.restoreAllMocks();
    });

    afterAll(() => {
      process.env[envName(ResolveConfigVariables.USE_HTTP)] = originalUseHttp;
    });

    async function createTestServer() {
      const builder = http.createServer({}, (req, res) => {
        if (req.url != '/archive.tgz') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Invalid Path ${req.url}` }));

          return;
        }

        let toSendBytes = totalBytes;
        let rangeStart = 0;

        if (req.headers.range) {
          rangeStart = parseInt(req.headers.range.match(/bytes=(\d+)-/)?.[1] ?? '0');
          toSendBytes = totalBytes - rangeStart;
        }

        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Length': toSendBytes,
          'Accept-Ranges': 'bytes',
        });

        const buffer = genBuffer(toSendBytes, rangeStart);

        res.write(buffer);

        res.end();
      });

      server = await new Promise<http.Server>((resolve) => {
        const s = builder.listen(0, () => resolve(s));
      });

      const address = server.address();
      utils.assertion(address !== null && typeof address !== 'string');

      return `http://localhost:${address.port}`;
    }

    /** Generate 4 bytes 00, then 4 bytes FF until "toGen" */
    function genBuffer(toGen: number, offset: number) {
      const buffer = Buffer.alloc(toGen);

      for (let i = 0; i < toGen; i++) {
        const byteId = offset + i;

        if (byteId % 8 < 4) {
          buffer.writeUInt8(0, i);
        } else {
          buffer.writeUInt8(255, i);
        }
      }

      return buffer;
    }

    it('should correctly allow HTTP requests', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => void 0);
      const baseurl = await createTestServer();

      const downloadDir = path.join(tmpdir, 'downloadDir');

      await utils.mkdir(downloadDir);

      const outfile = path.join(downloadDir, 'archive.tgz');
      const tmpfile = outfile + '.downloading';

      const options: MongoBinaryOpts = {
        arch: 'x64',
        downloadDir,
        os: {
          os: 'linux',
          dist: 'Ubuntu Linux',
          release: '24.04',
        },
        version: '8.0.0',
      };
      const mbd = new MongoBinaryDownload(options);
      mbd.isTTY = false;

      const resolved = await mbd.httpDownload(
        new URL(baseurl + '/archive.tgz'),
        {
          rejectUnauthorized: false,
        },
        outfile,
        tmpfile,
        1,
        0,
        1000
      );

      expect(resolved).toStrictEqual(outfile);

      const stat = await utils.statPath(outfile);

      expect(stat).not.toBeUndefined();
      utils.assertion(stat !== undefined); // for types

      expect(stat.size).toStrictEqual(totalBytes);

      const buffer = await fspromises.readFile(outfile, null);

      const expected = genBuffer(totalBytes, 0);

      expect(buffer).toStrictEqual(expected);
    });
  });
});
