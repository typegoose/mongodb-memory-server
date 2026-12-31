import os from 'os';
import { URL } from 'url';
import path from 'path';
import { promises as fspromises, createWriteStream, createReadStream, constants } from 'fs';
import { https, http } from 'follow-redirects';
import { createUnzip } from 'zlib';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import { createHash } from 'crypto';
import tar from 'tar-stream';
import yauzl from 'yauzl';
import MongoBinaryDownloadUrl from './MongoBinaryDownloadUrl';
import { HttpsProxyAgent } from 'https-proxy-agent';
import resolveConfig, { envToBool, ResolveConfigVariables } from './resolveConfig';
import debug from 'debug';
import { assertion, isNullOrUndefined, mkdir, pathExists, md5FromFile, statPath } from './utils';
import { DryMongoBinary } from './DryMongoBinary';
import { MongoBinaryOpts } from './MongoBinary';
import { clearLine } from 'readline';
import { DownloadError, GenericMMSError, Md5CheckFailedError } from './errors';
import { RequestOptions } from 'https';
import { OutgoingHttpHeaders } from 'http';

const log = debug('MongoMS:MongoBinaryDownload');

const retryableStatusCodes = [416, 429, 500, 503];

const retryableErrorCodes = [
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EPIPE',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNABORTED',
  'aborted',
];

/**
 * Create a passthrough that hashes everything flowing through it
 *
 * Used to checksum the binary as it is extracted, so the checksum describes what the archive
 * contained instead of whatever ended up on disk
 * @returns the passthrough stream, and a "digest" that is only valid once the stream has ended
 */
function md5PassThrough(): { stream: Transform; digest: () => string } {
  const hash = createHash('md5');

  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  return { stream, digest: () => hash.digest('hex') };
}

export interface MongoBinaryDownloadProgress {
  current: number;
  length: number;
  totalMb: number;
  lastPrintedAt: number;
}

/**
 * Download and extract the "mongod" binary
 */
export class MongoBinaryDownload {
  dlProgress: MongoBinaryDownloadProgress;
  protected _downloadingUrl?: string;

  /** These options are kind of raw, they are not run through DryMongoBinary.generateOptions */
  binaryOpts: Required<MongoBinaryOpts>;

  /** Determines if direct stdio should be done, or repeated `console.log`s */
  public isTTY: boolean = false;

  constructor(opts: MongoBinaryOpts) {
    assertion(typeof opts.downloadDir === 'string', new Error('An DownloadDir must be specified!'));
    const version = opts.version ?? resolveConfig(ResolveConfigVariables.VERSION);
    assertion(
      typeof version === 'string',
      new Error('An MongoDB Binary version must be specified!')
    );

    // DryMongoBinary.generateOptions cannot be used here, because its async
    this.binaryOpts = {
      platform: opts.platform ?? os.platform(),
      arch: opts.arch ?? os.arch(),
      version: version,
      downloadDir: opts.downloadDir,
      checkMD5: opts.checkMD5 ?? envToBool(resolveConfig(ResolveConfigVariables.MD5_CHECK)),
      systemBinary: opts.systemBinary ?? '',
      os: opts.os ?? { os: 'unknown' },
    };

    this.dlProgress = {
      current: 0,
      length: 0,
      totalMb: 0,
      lastPrintedAt: 0,
    };

    this.isTTY = process.stdout.isTTY;
  }

  /**
   * Get the full path with filename
   * @returns Absoulte Path with FileName
   */
  protected async getPath(): Promise<string> {
    const opts = await DryMongoBinary.generateOptions(this.binaryOpts);

    return DryMongoBinary.combineBinaryName(
      this.binaryOpts.downloadDir,
      await DryMongoBinary.getBinaryName(opts)
    );
  }

  /**
   * Get the path of the already downloaded "mongod" file
   * otherwise download it and then return the path
   */
  async getMongodPath(): Promise<string> {
    log('getMongodPath');
    const mongodPath = await this.getPath();

    if (await pathExists(mongodPath)) {
      log(`getMongodPath: mongod path "${mongodPath}" already exists, using this`);

      return mongodPath;
    }

    const mongoDBArchive = await this.startDownload();
    await this.extract(mongoDBArchive);
    await fspromises.unlink(mongoDBArchive);

    if (await pathExists(mongodPath)) {
      return mongodPath;
    }

    throw new Error(`Cannot find downloaded mongod binary by path "${mongodPath}"`);
  }

  /**
   * Download the MongoDB Archive and check it against an MD5
   * @returns The MongoDB Archive location
   */
  async startDownload(): Promise<string> {
    log('startDownload');
    const mbdUrl = new MongoBinaryDownloadUrl(this.binaryOpts);

    await mkdir(this.binaryOpts.downloadDir);

    try {
      await fspromises.access(this.binaryOpts.downloadDir, constants.X_OK | constants.W_OK); // check that this process has permissions to create files & modify file contents & read file contents
    } catch (err) {
      console.error(
        `Download Directory at "${this.binaryOpts.downloadDir}" does not have sufficient permissions to be used by this process\n` +
          'Needed Permissions: Write & Execute (-wx)\n'
      );
      throw err;
    }

    const downloadUrl = await mbdUrl.getDownloadUrl();

    const mongoDBArchive = await this.download(downloadUrl);

    await this.makeMD5check(`${downloadUrl}.md5`, mongoDBArchive);

    return mongoDBArchive;
  }

  /**
   * Download MD5 file and check it against the MongoDB Archive
   * @param urlForReferenceMD5 URL to download the MD5
   * @param mongoDBArchive The MongoDB Archive file location
   *
   * @returns {undefined} if "checkMD5" is falsey
   * @returns {true} if the md5 check was successful
   * @throws if the md5 check failed
   */
  async makeMD5check(
    urlForReferenceMD5: string,
    mongoDBArchive: string
  ): Promise<boolean | undefined> {
    log('makeMD5check: Checking MD5 of downloaded binary...');

    if (!this.binaryOpts.checkMD5) {
      log('makeMD5check: checkMD5 is disabled');

      return undefined;
    }

    const archiveMD5Path = await this.download(urlForReferenceMD5);
    const signatureContent = (await fspromises.readFile(archiveMD5Path)).toString('utf-8');
    const regexMatch = signatureContent.match(/^\s*([\w\d]+)\s*/i);
    const md5SigRemote = regexMatch ? regexMatch[1] : null;
    const md5SigLocal = await md5FromFile(mongoDBArchive);
    log(`makeMD5check: Local MD5: ${md5SigLocal}, Remote MD5: ${md5SigRemote}`);

    if (md5SigRemote !== md5SigLocal) {
      throw new Md5CheckFailedError(md5SigLocal, md5SigRemote || 'unknown');
    }

    await fspromises.unlink(archiveMD5Path);

    return true;
  }

  /**
   * Download file from downloadUrl
   * @param downloadUrl URL to download a File
   * @returns The Path to the downloaded archive file
   */
  async download(downloadUrl: string): Promise<string> {
    const proxy =
      process.env['yarn_https-proxy'] ||
      process.env.yarn_proxy ||
      process.env['npm_config_https-proxy'] ||
      process.env.npm_config_proxy ||
      process.env.https_proxy ||
      process.env.http_proxy ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY;

    const strictSsl = envToBool(resolveConfig(ResolveConfigVariables.STRICT_SSL));

    const urlObject = new URL(downloadUrl);
    urlObject.port = urlObject.port || '443';

    log(`Download for URL "${downloadUrl}", with proxy "${proxy}" and strict SSL "${strictSsl}"`);

    const requestOptions: RequestOptions = {
      method: 'GET',
      rejectUnauthorized: strictSsl,
      agent: proxy ? new HttpsProxyAgent(proxy) : undefined,
    };

    const filename = urlObject.pathname.split('/').pop();

    if (!filename) {
      throw new Error(`MongoBinaryDownload: missing filename for url "${downloadUrl}"`);
    }

    const downloadLocation = path.resolve(this.binaryOpts.downloadDir, filename);
    const tempDownloadLocation = path.resolve(
      this.binaryOpts.downloadDir,
      `${filename}.downloading`
    );
    log(`download: Downloading${proxy ? ` via proxy "${proxy}"` : ''}: "${downloadUrl}"`);

    if (await pathExists(downloadLocation)) {
      log('download: Already downloaded archive found, skipping download');

      return downloadLocation;
    }

    this.assignDownloadingURL(urlObject);

    const downloadedFile = await this.httpDownload(
      urlObject,
      requestOptions,
      downloadLocation,
      tempDownloadLocation
    ).catch((err) => {
      log(`Error:`, err);
      throw err;
    });

    return downloadedFile;
  }

  /**
   * Extract given Archive
   * @param mongoDBArchive Archive location
   * @returns extracted directory location
   */
  async extract(mongoDBArchive: string): Promise<string> {
    log('extract');
    const mongodbFullPath = await this.getPath();
    log(`extract: archive: "${mongoDBArchive}" final: "${mongodbFullPath}"`);

    await mkdir(path.dirname(mongodbFullPath));

    const filter = (file: string) => /(?:bin\/(?:mongod(?:\.exe)?))$/i.test(file);

    let extractedChecksum: string | undefined;

    if (/(.tar.gz|.tgz)$/.test(mongoDBArchive)) {
      extractedChecksum = await this.extractTarGz(mongoDBArchive, mongodbFullPath, filter);
    } else if (/.zip$/.test(mongoDBArchive)) {
      extractedChecksum = await this.extractZip(mongoDBArchive, mongodbFullPath, filter);
    } else {
      throw new Error(
        `MongoBinaryDownload: unsupported archive "${mongoDBArchive}" (downloaded from "${
          this._downloadingUrl ?? 'unknown'
        }"). Broken archive from MongoDB Provider?`
      );
    }

    if (!(await pathExists(mongodbFullPath))) {
      throw new Error(
        `MongoBinaryDownload: missing mongod binary in "${mongoDBArchive}" (downloaded from "${
          this._downloadingUrl ?? 'unknown'
        }"). Broken archive from MongoDB Provider?`
      );
    }

    const filename = path.basename(mongodbFullPath);

    log(`extract: Binary "${filename}" extracted, verifying checksum`);

    // checksum of the extracted binary, not the archive (that is checked in "makeMD5check")
    const binaryChecksum = await md5FromFile(mongodbFullPath);

    // "extractedChecksum" was taken from the archive as the binary was extracted, so a difference
    // means what was written is not what the archive contained
    if (!isNullOrUndefined(extractedChecksum) && extractedChecksum !== binaryChecksum) {
      throw new GenericMMSError(
        `MongoBinaryDownload: the extracted binary at "${mongodbFullPath}" does not match what was extracted from "${mongoDBArchive}"!
This likely means there has been a bug or your filesystem is bad, please report this!
(expected: "${extractedChecksum}", actual: "${binaryChecksum}")`
      );
    }

    // written in the "md5sum -c" binary-mode format ("CHECKSUM *FILENAME"), so it can also be verified manually
    await fspromises.writeFile(`${mongodbFullPath}.md5`, `${binaryChecksum} *${filename}\n`);

    log(`extract: Binary "${filename}" checksum verified. Binary is ready for use.`);

    return mongodbFullPath;
  }

  /**
   * Extract a .tar.gz archive
   * @param mongoDBArchive Archive location
   * @param extractPath Directory to extract to
   * @param filter Method to determine which files to extract
   * @returns The md5 checksum of the extracted file, if there was one.
   */
  async extractTarGz(
    mongoDBArchive: string,
    extractPath: string,
    filter: (file: string) => boolean
  ): Promise<string | undefined> {
    log('extractTarGz');
    const extract = tar.extract();
    /** the write of the extracted binary, so this function can await the bytes actually reaching disk */
    let writeDone: Promise<void> | undefined;
    /** the md5 of the extracted entry, only valid once "writeDone" resolved */
    let digest: (() => string) | undefined;

    await new Promise<void>((res, rej) => {
      extract.on('entry', (header, readStream, next) => {
        if (filter(header.name)) {
          const writestream = createWriteStream(extractPath, { mode: 0o775 });

          const hashing = md5PassThrough();
          digest = hashing.digest;
          // a failed write has to fail the extraction, otherwise the entry never ends and this hangs
          writeDone = pipeline(readStream, hashing.stream, writestream).catch(rej);
        }

        readStream.on('end', () => next());
        readStream.resume();
      });

      createReadStream(mongoDBArchive)
        .on('error', (err) => {
          rej(new GenericMMSError('Unable to open tarball ' + mongoDBArchive + ': ' + err));
        })
        .pipe(createUnzip())
        .on('error', (err) => {
          rej(new GenericMMSError('Error during unzip for ' + mongoDBArchive + ': ' + err));
        })
        .pipe(extract)
        .on('error', (err) => {
          rej(new GenericMMSError('Error during untar for ' + mongoDBArchive + ': ' + err));
        })
        .on('finish', res);
    });

    // the archive being fully parsed does not mean the extracted file is fully written yet
    await writeDone;

    return digest?.();
  }

  /**
   * Extract a .zip archive
   * @param mongoDBArchive Archive location
   * @param extractPath Directory to extract to
   * @param filter Method to determine which files to extract
   * @returns The md5 checksum of the extracted file, if there was one.
   */
  async extractZip(
    mongoDBArchive: string,
    extractPath: string,
    filter: (file: string) => boolean
  ): Promise<string | undefined> {
    log('extractZip');
    /** the md5 of the extracted entry, only valid once the entry has been written */
    let digest: (() => string) | undefined;

    const zipfile = await yauzl.openPromise(mongoDBArchive, { lazyEntries: true });

    for await (const entry of zipfile.eachEntry()) {
      if (!filter(entry.fileName)) {
        continue;
      }

      const readstream = await zipfile.openReadStreamPromise(entry);
      const writestream = createWriteStream(extractPath, { mode: 0o775 });

      // checksum the entry on its way to disk, so the checksum describes what the archive
      // contained instead of whatever ended up being written
      const hashing = md5PassThrough();
      digest = hashing.digest;

      await pipeline(readstream, hashing.stream, writestream);
    }

    return digest?.();
  }

  /**
   * Download given httpOptions to tempDownloadLocation, then move it to downloadLocation
   * @param url The URL to download the file from
   * @param httpOptions The httpOptions directly passed to https.get
   * @param downloadLocation The location the File should be after the download
   * @param tempDownloadLocation The location the File should be while downloading
   * @param maxRetries Maximum number of retries on download failure
   * @param baseDelay Base delay in milliseconds for retrying the download
   * @param timeout The time of inactivity(0bytes/second) after which the request is canceled
   */
  async httpDownload(
    url: URL,
    httpOptions: RequestOptions,
    downloadLocation: string,
    tempDownloadLocation: string,
    maxRetries?: number,
    baseDelay: number = 1000,
    timeout: number = 60000
  ): Promise<string> {
    log('httpDownload');
    const downloadUrl = this.assignDownloadingURL(url);

    const maxRedirects = parseInt(resolveConfig(ResolveConfigVariables.MAX_REDIRECTS) ?? '');
    const useHttpsOptions: Parameters<typeof https.get>[1] = {
      maxRedirects: Number.isNaN(maxRedirects) ? 2 : maxRedirects,
      ...httpOptions,
    };

    // Get maxRetries from config if not provided
    const retriesFromConfig = parseInt(resolveConfig(ResolveConfigVariables.MAX_RETRIES) ?? '');
    const retries =
      typeof maxRetries === 'number'
        ? maxRetries
        : !Number.isNaN(retriesFromConfig)
          ? retriesFromConfig
          : 3;

    // start at 1 attempt as there are basically no 0 attemps
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        return await this.attemptDownload(
          url,
          useHttpsOptions,
          downloadLocation,
          tempDownloadLocation,
          downloadUrl,
          timeout
        );
      } catch (error: any) {
        const shouldRetry =
          (error instanceof DownloadError &&
            retryableStatusCodes.some((code) => error?.code === `Status: ${code}`)) ||
          (error?.code && retryableErrorCodes.includes(error.code));

        if (!shouldRetry || attempt === retries) {
          if (error instanceof DownloadError) {
            error.maxRetries = retries;
            error.attempts = attempt;
          }

          throw error;
        }

        const base = baseDelay * Math.pow(2, attempt);
        const jitter = Math.floor(Math.random() * 1000);
        const delay = base + jitter;
        log(
          `httpDownload: attempt ${attempt + 1} failed with ${error.message}, retrying in ${delay}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    const error = new DownloadError(downloadUrl, 'Max retries exceeded', 'Max retries exceeded');
    error.maxRetries = retries;
    error.attempts = retries;

    throw error;
  }

  /**
   * Attempt to download the file from the given URL
   * This function is used internally by `httpDownload`
   * @param url The URL to download the file from
   * @param useHttpsOptions The httpOptions directly passed to https.get
   * @param downloadLocation The location the File should be after the download
   * @param tempDownloadLocation The location the File should be while downloading
   * @param downloadUrl The url as a string for error messages
   * @param timeout The time of inactivity(0bytes/second) after which the request is canceled
   * @private
   */
  private async attemptDownload(
    url: URL,
    useHttpsOptions: RequestOptions,
    downloadLocation: string,
    tempDownloadLocation: string,
    downloadUrl: string,
    timeout: number = 60000
  ): Promise<string> {
    /** Offset to resume from; for now a non-0 value indicates to use file "append" mode */
    let offset = 0;

    if (envToBool(resolveConfig(ResolveConfigVariables.RESUME_DOWNLOAD))) {
      const stat = await statPath(tempDownloadLocation);

      if (stat && stat.size != 0) {
        // dont modify the given options, otherwise the next attempt would also send this "Range"
        useHttpsOptions = {
          ...useHttpsOptions,
          headers: {
            ...(useHttpsOptions.headers as OutgoingHttpHeaders | undefined),
            Range: `bytes=${stat.size}-`,
          },
        };
        offset = stat.size;
        log(`httpDownload: resuming download at ${offset}`);
      }
    }

    return new Promise((resolve, reject) => {
      log(`httpDownload: trying to download "${downloadUrl}"`);

      const protocol = envToBool(resolveConfig(ResolveConfigVariables.USE_HTTP)) ? http : https;
      let responseReceived = false;
      let timedOut = false;

      const request = protocol.get(url.href, useHttpsOptions, async (response) => {
        responseReceived = true;

        response.setTimeout(timeout, () => {
          timedOut = true;
          response.destroy();
        });

        if (response.statusCode != 200 && response.statusCode != 206) {
          response.resume();

          if (response.statusCode === 403) {
            reject(
              new DownloadError(
                downloadUrl,
                "Status Code is 403 (MongoDB's 404)\n" +
                  "This means that the requested version-platform combination doesn't exist\n" +
                  "Try to use different version 'new MongoMemoryServer({ binary: { version: 'X.Y.Z' } })'\n" +
                  'List of available versions can be found here: ' +
                  'https://www.mongodb.com/download-center/community/releases/archive',
                'Status: 403'
              )
            );

            return;
          }

          // delete temporary file on "416: Range Not Satisfiable" and let it re-try
          if (response.statusCode === 416) {
            await fspromises.rm(tempDownloadLocation, { force: true });
          }

          reject(
            new DownloadError(
              downloadUrl,
              `Status Code isn't 200! (it is ${response.statusCode})`,
              `Status: ${response.statusCode}`
            )
          );

          return;
        }

        // content-length, otherwise 0
        // note that content-length will not be the full size when resuming a download via "Range"
        let contentLength: number;

        if (typeof response.headers['content-length'] != 'string') {
          log('Response header "content-length" is empty!');
          contentLength = 0;
        } else {
          contentLength = parseInt(response.headers['content-length'], 10);

          if (Number.isNaN(contentLength)) {
            log('Response header "content-length" resolved to NaN!');
            contentLength = 0;
          }
        }

        // error if the content-length header is missing or is 0 if config option "DOWNLOAD_IGNORE_MISSING_HEADER" is not set to "true"
        if (
          !envToBool(resolveConfig(ResolveConfigVariables.DOWNLOAD_IGNORE_MISSING_HEADER)) &&
          contentLength <= 0
        ) {
          response.resume();
          reject(
            new DownloadError(
              downloadUrl,
              'Response header "content-length" does not exist or resolved to NaN',
              'Invalid Content-Length'
            )
          );

          return;
        }

        this.dlProgress.current = 0;
        this.dlProgress.length = contentLength;
        this.dlProgress.totalMb = Math.round((this.dlProgress.length / 1048576) * 10) / 10;

        // "w" opens for write, creates the file if it does not exist, or truncates if it does
        // "a" opens for append, creates the file if it does not exist
        // a server may ignore "Range" and send the full file with "200", then the partial file has to be overwritten
        const flags = offset !== 0 && response.statusCode === 206 ? 'a' : 'w';

        // not using option "start" as we already open in "append" mode
        const fileStream = createWriteStream(tempDownloadLocation, { /* start: offset, */ flags });

        response.on('data', (chunk: any) => {
          this.printDownloadProgress(chunk);
        });

        try {
          // Await teardown of both streams after failures before allowing a retry. Otherwise a new
          // attempt can open and inspect the temporary file while the previous write is still active.
          await pipeline(response, fileStream);

          if (this.dlProgress.current < this.dlProgress.length && !url.pathname.endsWith('.md5')) {
            reject(
              new DownloadError(
                downloadUrl,
                `Too small (${this.dlProgress.current} bytes) mongod binary downloaded.`,
                'File too small'
              )
            );

            return;
          }

          this.printDownloadProgress({ length: 0 }, true);

          await fspromises.rename(tempDownloadLocation, downloadLocation);
          log(`httpDownload: moved "${tempDownloadLocation}" to "${downloadLocation}"`);

          resolve(downloadLocation);
        } catch (err) {
          log(`Response with error for download "${downloadUrl}"!, Error:`, (err as Error).message);

          if (timedOut) {
            reject(
              new DownloadError(downloadUrl, `Request timeout after ${timeout}ms`, 'ETIMEDOUT')
            );

            return;
          }

          const code = (err as any)?.code ?? (err as Error).message;
          reject(new DownloadError(downloadUrl, (err as Error).message, code));
        }
      });

      request.on('error', (err: Error) => {
        // Once a response exists, pipeline owns the response/file stream teardown and will reject
        // the attempt after cleanup. Rejecting here would let a retry overlap that teardown.
        if (responseReceived) {
          return;
        }

        log(`Request failed for download "${downloadUrl}"!, Error:`, err.message);

        const code = (err as any)?.code ?? err.message;
        reject(new DownloadError(downloadUrl, err.message, code));
      });

      request.setTimeout(timeout, () => {
        timedOut = true;

        if (!responseReceived) {
          reject(new DownloadError(downloadUrl, `Request timeout after ${timeout}ms`, 'ETIMEDOUT'));
        }

        request.destroy();
      });
    });
  }

  /**
   * Print the Download Progress to STDOUT
   * @param chunk A chunk to get the length
   */
  printDownloadProgress(chunk: { length: number }, forcePrint: boolean = false): void {
    this.dlProgress.current += chunk.length;

    const now = Date.now();

    if (now - this.dlProgress.lastPrintedAt < 2000 && !forcePrint) {
      return;
    }

    this.dlProgress.lastPrintedAt = now;

    const percentComplete =
      Math.round(((100.0 * this.dlProgress.current) / this.dlProgress.length) * 10) / 10;
    const mbComplete = Math.round((this.dlProgress.current / 1048576) * 10) / 10;

    const crReturn = this.binaryOpts.platform === 'win32' ? '\x1b[0G' : '\r';
    const message = `Downloading MongoDB "${this.binaryOpts.version}": ${percentComplete}% (${mbComplete}mb / ${this.dlProgress.totalMb}mb)${crReturn}`;

    if (this.isTTY) {
      // if TTY overwrite last line over and over until finished and clear line to avoid residual characters
      clearLine(process.stdout, 0); // this is because "process.stdout.clearLine" does not exist anymore
      process.stdout.write(message);
    } else {
      console.log(message);
    }
  }

  /**
   * Helper function to de-duplicate assigning "_downloadingUrl"
   */
  assignDownloadingURL(url: URL): string {
    this._downloadingUrl = url.href;

    return this._downloadingUrl;
  }
}

export default MongoBinaryDownload;
