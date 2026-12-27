import debug from 'debug';
import findCacheDir from 'find-cache-dir';
import { promises as fspromises } from 'fs';
import { arch, homedir, platform } from 'os';
import * as path from 'path';
import { BinaryNotFoundError, NoRegexMatchError, ParseArchiveRegexError } from './errors';
import { AnyOS, getOS, isLinuxOS, OtherOS } from './getos';
import { MongoBinaryDownloadUrl } from './MongoBinaryDownloadUrl';
import {
  DEFAULT_VERSION,
  envToBool,
  packageJsonPath,
  ResolveConfigVariables,
  resolveConfig,
} from './resolveConfig';
import {
  assertion,
  checkBinaryPermissions,
  isNullOrUndefined,
  lockfilePath,
  md5FromFile,
  pathExists,
  statPath,
} from './utils';

const log = debug('MongoMS:DryMongoBinary');

/** a real "mongod" binary is always well above this size; anything smaller indicates a truncated download/extraction */
const MIN_BINARY_SIZE_BYTES = 1024 * 1024;

/** Interface for general options required to pass-around (all optional) */
export interface BaseDryMongoBinaryOptions {
  version?: string;
  downloadDir?: string;
  os?: AnyOS;
  arch?: string;
  platform?: string;
  systemBinary?: string;
}

/** Interface for general options required to pass-aroung (version not optional) */
export interface DryMongoBinaryOptions extends BaseDryMongoBinaryOptions {
  version: NonNullable<BaseDryMongoBinaryOptions['version']>;
}

/** Interface for the options arguments in function "DryMongoBinary.getBinaryName" */
export interface DryMongoBinaryNameOptions {
  version: NonNullable<DryMongoBinaryOptions['version']>;
  arch: NonNullable<DryMongoBinaryOptions['arch']>;
  platform: NonNullable<DryMongoBinaryOptions['platform']>;
  os: NonNullable<DryMongoBinaryOptions['os']>;
}

/** Interface to store all generated Paths that would be possible a binary would be in */
export interface DryMongoBinaryPaths {
  /** Path from `DOWNLOAD_DIR` config option */
  resolveConfig: string;
  /** Path for "~/.config/" (user home) */
  homeCache: string;
  /** Path for "PROJECT/node_modules/.cache/" (project local cache) */
  modulesCache: string;
  /** Path for relative to CWD "CWD/" (relative CWD path) */
  relative: string;
}

/**
 * Interface for "DryMongoBinary.parseArchiveNameRegex"'s regex groups
 */
export interface DryMongoBinaryArchiveRegexGroups {
  platform?: string;
  arch?: string;
  dist?: string;
  version?: string;
}

/**
 * Locate an Binary, without downloading / locking
 */
export class DryMongoBinary {
  /**
   * Binaries already found, values are: [Version, Path]
   */
  static binaryCache: Map<string, string> = new Map();

  /**
   * Try to locate an existing binary
   * @returns The Path to an Binary Found, or undefined
   */
  static async locateBinary(opts: DryMongoBinaryOptions): Promise<string | undefined> {
    log(`locateBinary: Trying to locate Binary for version "${opts.version}"`);
    const useOpts = await this.generateOptions(opts);

    if (useOpts.systemBinary) {
      log(`locateBinary: env "SYSTEM_BINARY" was provided with value: "${useOpts.systemBinary}"`);

      const systemReturn = await this.getSystemPath(path.resolve(useOpts.systemBinary));

      if (isNullOrUndefined(systemReturn)) {
        throw new BinaryNotFoundError(useOpts.systemBinary, ' (systemBinary)');
      }

      return systemReturn;
    }

    if (this.binaryCache.has(opts.version)) {
      const binary = this.binaryCache.get(opts.version);
      log(`locateBinary: Requested Version found in cache: "[${opts.version}, ${binary}]"`);

      return binary;
    }

    log('locateBinary: running generateDownloadPath');
    const returnValue = await this.generateDownloadPath(useOpts);

    if (!returnValue[0]) {
      log('locateBinary: could not find a existing binary');

      return undefined;
    }

    // check for the race-condition of "extraction started, but not finished"
    // or said differently, the file "exists" but is not fully extracted yet
    // see https://github.com/typegoose/mongodb-memory-server/issues/872
    if (
      returnValue[0] &&
      (await pathExists(lockfilePath(path.dirname(returnValue[1]), useOpts.version)))
    ) {
      log('locateBinary: binary found, but also a download-lock, trying to resolve lock');

      return undefined;
    }

    const foundBinaryPath = returnValue[1];

    if (await this.isBinaryCorrupted(foundBinaryPath)) {
      await this.deleteBinary(foundBinaryPath);

      return undefined;
    }

    log(`locateBinary: found binary at "${foundBinaryPath}"`);
    this.binaryCache.set(opts.version, foundBinaryPath);

    return foundBinaryPath;
  }

  /**
   * Check whether the binary at "binaryPath" is corrupted:
   * - it cannot be stat'd
   * - it is below the expected minimum size (truncated download/extraction)
   * - its checksum sidecar (`<binary>.md5`) is missing (it is always written on successful
   *   extraction, so its absence means an incomplete/pre-existing extraction)
   * - (opt-in via "VALIDATE_BINARY_CHECKSUM") its content does not match the checksum sidecar
   */
  private static async isBinaryCorrupted(binaryPath: string): Promise<boolean> {
    const binaryStat = await statPath(binaryPath);

    if (isNullOrUndefined(binaryStat)) {
      log(`isBinaryCorrupted: could not stat binary at "${binaryPath}", treating as corrupted`);

      return true;
    }

    if (binaryStat.size < MIN_BINARY_SIZE_BYTES) {
      log(
        `isBinaryCorrupted: binary at "${binaryPath}" is only "${binaryStat.size}" bytes (expected at least "${MIN_BINARY_SIZE_BYTES}"), treating as corrupted`
      );

      return true;
    }

    const checksumFile = `${binaryPath}.md5`;

    if (!(await pathExists(checksumFile))) {
      log(`isBinaryCorrupted: no checksum file exists for "${binaryPath}", treating as corrupted`);

      return true;
    }

    // opt-in, default off: hashing the full binary on every start has a real cost
    if (envToBool(resolveConfig(ResolveConfigVariables.VALIDATE_BINARY_CHECKSUM))) {
      const [checksumFileContent, actualChecksum] = await Promise.all([
        fspromises.readFile(checksumFile, 'utf-8'),
        md5FromFile(binaryPath),
      ]);
      // The sidecar is written as "CHECKSUM *FILENAME" (md5sum's binary-mode format).
      // As we know the file we want to check, we can safely ignore the filename.
      const expectedChecksum = checksumFileContent.trim().split(/\s+/)[0];

      if (expectedChecksum !== actualChecksum) {
        log(
          `isBinaryCorrupted: checksum mismatch for binary at "${binaryPath}" (expected: "${expectedChecksum}", actual: "${actualChecksum}"), treating as corrupted`
        );

        return true;
      }
    }

    return false;
  }

  /**
   * Remove a corrupted binary and its checksum sidecar
   */
  private static async deleteBinary(binaryPath: string): Promise<void> {
    log(`deleteBinary: deleting ${binaryPath} + checksum`);

    await fspromises.rm(binaryPath, { force: true });
    await fspromises.rm(`${binaryPath}.md5`, { force: true });
  }

  /**
   * Ensure the given options fulfill {@link DryMongoBinaryOptions} by defaulting them
   * @param opts The options to ensure
   * @returns The ensured options
   */
  static getEnsuredOptions(opts?: BaseDryMongoBinaryOptions): DryMongoBinaryOptions {
    const defaultVersion = resolveConfig(ResolveConfigVariables.VERSION) ?? DEFAULT_VERSION;

    return isNullOrUndefined(opts)
      ? { version: defaultVersion }
      : { ...opts, version: opts.version || defaultVersion };
  }

  /**
   * Generate All required options for the binary name / path generation
   */
  static async generateOptions(
    opts?: BaseDryMongoBinaryOptions
  ): Promise<Required<DryMongoBinaryOptions>> {
    log('generateOptions');
    const ensuredOpts = DryMongoBinary.getEnsuredOptions(opts);

    const final: Required<DryMongoBinaryOptions> = {
      version: ensuredOpts.version,
      downloadDir:
        resolveConfig(ResolveConfigVariables.DOWNLOAD_DIR) || ensuredOpts.downloadDir || '',
      os: ensuredOpts.os ?? (await getOS()),
      platform: ensuredOpts.platform || platform(),
      arch: ensuredOpts.arch || arch(),
      systemBinary:
        resolveConfig(ResolveConfigVariables.SYSTEM_BINARY) || ensuredOpts.systemBinary || '',
    };

    final.downloadDir = path.dirname((await this.generateDownloadPath(final))[1]);

    // if truthy
    if (
      resolveConfig(ResolveConfigVariables.ARCHIVE_NAME) ||
      resolveConfig(ResolveConfigVariables.DOWNLOAD_URL)
    ) {
      // "DOWNLOAD_URL" will be used over "ARCHIVE_NAME"
      // the "as string" cast is there because it is already checked that one of the 2 exists, and "resolveConfig" ensures it only returns strings
      const input = (resolveConfig(ResolveConfigVariables.DOWNLOAD_URL) ||
        resolveConfig(ResolveConfigVariables.ARCHIVE_NAME)) as string;

      log(
        `generateOptions: ARCHIVE_NAME or DOWNLOAD_URL defined, generating options based on that (input: "${input}")`
      );

      return this.parseArchiveNameRegex(input, final);
    }

    return final;
  }

  /**
   * Parse "input" into DryMongoBinaryOptions
   * @param input The Input to be parsed with the regex
   * @param opts The Options which will be augmented with "input"
   * @returns The Augmented options
   */
  static parseArchiveNameRegex(
    input: string,
    opts: Required<DryMongoBinaryOptions>
  ): Required<DryMongoBinaryOptions> {
    log(`parseArchiveNameRegex (input: "${input}")`);

    const archiveMatches =
      /mongodb-(?<platform>linux|win32|windows|osx|macos)(?:-ssl-|-)(?<arch>\w{4,})(?:-(?<dist>\w+)|)(?:-ssl-|-)(?:v|)(?<version>[\d.]+(?:-latest|))\./gim.exec(
        input
      );

    assertion(!isNullOrUndefined(archiveMatches), new NoRegexMatchError('input'));

    // this error is kinda impossible to test, because the regex we use either has matches that are groups or no matches
    assertion(!isNullOrUndefined(archiveMatches.groups), new NoRegexMatchError('input', 'groups'));

    const groups: DryMongoBinaryArchiveRegexGroups = archiveMatches.groups;

    assertion(
      typeof groups.version === 'string' && groups.version.length > 1,
      new ParseArchiveRegexError('version')
    );
    // the following 2 assertions are hard to test, because the regex has restrictions that are more strict than the assertions
    assertion(
      typeof groups.platform === 'string' && groups.platform.length > 1,
      new ParseArchiveRegexError('platform')
    );
    assertion(
      typeof groups.arch === 'string' && groups.arch.length >= 4,
      new ParseArchiveRegexError('arch')
    );

    opts.version = groups.version;
    opts.arch = groups.arch;

    if (groups.platform === 'linux') {
      const distMatches = groups.dist ? /([a-z]+)(\d*)/gim.exec(groups.dist) : null;

      opts.os = {
        os: 'linux',
        dist: typeof distMatches?.[1] === 'string' ? distMatches[1] : 'unknown',
        // "release" should be able to be discarded in this case
        release: '',
      };
    } else {
      opts.os = { os: groups.platform } as OtherOS;
    }

    return opts;
  }

  /**
   * Get the full path with filename
   * @returns Absoulte Path with FileName
   */
  static async getBinaryName(opts: DryMongoBinaryNameOptions): Promise<string> {
    log('getBinaryName');

    let binaryName: string;

    if (envToBool(resolveConfig(ResolveConfigVariables.USE_ARCHIVE_NAME_FOR_BINARY_NAME))) {
      const archiveName = await new MongoBinaryDownloadUrl(opts).getArchiveName();
      binaryName = path.parse(archiveName).name;
    } else {
      const addExe = opts.platform === 'win32' ? '.exe' : '';
      const dist = isLinuxOS(opts.os) ? opts.os.dist : opts.os.os;

      binaryName = `mongod-${opts.arch}-${dist}-${opts.version}${addExe}`;
    }

    return binaryName;
  }

  /**
   * Combine basePath with binaryName
   */
  static combineBinaryName(basePath: string, binaryName: string): string {
    log('combineBinaryName');

    return path.resolve(basePath, binaryName);
  }

  /**
   * Probe if the provided "systemBinary" is an existing path
   * @param systemBinary The Path to probe for an System-Binary
   * @returns System Binary path or undefined
   */
  static async getSystemPath(systemBinary: string): Promise<string | undefined> {
    log('getSystempath');
    try {
      await checkBinaryPermissions(systemBinary);

      log(`getSystemPath: found system binary path at "${systemBinary}"`);

      return systemBinary; // returns if "access" is successful
    } catch (err) {
      log(
        `getSystemPath: can't find system binary at "${systemBinary}".\n${
          err instanceof Error ? err.message : err
        }`
      );
    }

    return undefined;
  }

  /**
   * Generate an "MongoBinaryPaths" object
   *
   * This Function should not hit the FileSystem
   * @returns an finished "MongoBinaryPaths" object
   */
  static async generatePaths(
    opts: DryMongoBinaryOptions & DryMongoBinaryNameOptions
  ): Promise<DryMongoBinaryPaths> {
    log('generatePaths', opts);
    const final: DryMongoBinaryPaths = {
      homeCache: '',
      modulesCache: '',
      relative: '',
      resolveConfig: '',
    };
    const binaryName = await this.getBinaryName(opts);
    // Assign "node_modules/.cache" to modulesCache

    // if we're in postinstall script, npm will set the cwd too deep
    // when in postinstall, npm will provide an "INIT_CWD" env variable
    let nodeModulesDLDir = process.env['INIT_CWD'] || process.cwd();
    // as long as "node_modules/mongodb-memory-server*" is included in the path, go the paths up
    while (nodeModulesDLDir.includes(`node_modules${path.sep}mongodb-memory-server`)) {
      nodeModulesDLDir = path.resolve(nodeModulesDLDir, '..', '..');
    }

    const configPackagePath = packageJsonPath();

    // use the same "node_modules/.cache" as the package.json that was found for config options, if available
    if (configPackagePath && (await pathExists(path.resolve(configPackagePath, 'node_modules')))) {
      nodeModulesDLDir = configPackagePath;
    }

    const tmpModulesCache = findCacheDir({
      name: 'mongodb-memory-server',
      cwd: nodeModulesDLDir,
    });

    if (!isNullOrUndefined(tmpModulesCache)) {
      final.modulesCache = this.combineBinaryName(path.resolve(tmpModulesCache), binaryName);
    }

    const homeCache = path.resolve(this.homedir(), '.cache/mongodb-binaries');

    final.homeCache = this.combineBinaryName(homeCache, binaryName);

    // Resolve the config value "DOWNLOAD_DIR" if provided, otherwise remove from list
    const resolveConfigValue =
      opts.downloadDir || resolveConfig(ResolveConfigVariables.DOWNLOAD_DIR);

    if (!isNullOrUndefined(resolveConfigValue) && resolveConfigValue.length > 0) {
      log(`generatePaths: resolveConfigValue is not empty`);
      final.resolveConfig = this.combineBinaryName(resolveConfigValue, binaryName);
    }

    // Resolve relative to cwd if no other has been found
    final.relative = this.combineBinaryName(
      path.resolve(process.cwd(), 'mongodb-binaries'),
      binaryName
    );

    return final;
  }

  /**
   * Generate the Path where an Binary will be located
   * @returns "boolean" indicating if the binary exists at the provided path, and "string" the path to use for the binary
   */
  static async generateDownloadPath(
    opts: DryMongoBinaryOptions & DryMongoBinaryNameOptions
  ): Promise<[boolean, string]> {
    const preferGlobal = envToBool(resolveConfig(ResolveConfigVariables.PREFER_GLOBAL_PATH));
    log(`generateDownloadPath: Generating Download Path, preferGlobal: "${preferGlobal}"`);
    const paths = await this.generatePaths(opts);

    log('generateDownloadPath: Paths:', paths, opts.systemBinary);

    // SystemBinary will only be returned if defined and paths exists
    if (!!opts.systemBinary && (await pathExists(opts.systemBinary))) {
      const sysPath = await this.getSystemPath(opts.systemBinary);

      if (!isNullOrUndefined(sysPath)) {
        return [true, sysPath];
      }
    }

    // Section where paths are probed for an existing binary
    if (await pathExists(paths.resolveConfig)) {
      log(
        `generateDownloadPath: Found binary in resolveConfig (DOWNLOAD_DIR): "${paths.resolveConfig}"`
      );

      return [true, paths.resolveConfig];
    }
    if (await pathExists(paths.homeCache)) {
      log(`generateDownloadPath: Found binary in homeCache: "${paths.homeCache}"`);

      return [true, paths.homeCache];
    }
    if (await pathExists(paths.modulesCache)) {
      log(`generateDownloadPath: Found binary in modulesCache: "${paths.modulesCache}"`);

      return [true, paths.modulesCache];
    }
    if (await pathExists(paths.relative)) {
      log(`generateDownloadPath: Found binary in relative: "${paths.relative}"`);

      return [true, paths.relative];
    }

    // Section where binary path gets generated when no binary was found
    log(`generateDownloadPath: no existing binary for version "${opts.version}" was found`);

    if (paths.resolveConfig.length > 0) {
      log(`generateDownloadPath: using resolveConfig (DOWNLOAD_DIR) "${paths.resolveConfig}"`);

      return [false, paths.resolveConfig];
    }
    if (preferGlobal && !!paths.homeCache) {
      log(`generateDownloadPath: using global (preferGlobal) "${paths.homeCache}"`);

      return [false, paths.homeCache];
    }
    // this case may not happen, if somehow the cwd gets changed outside of "node_modules" reach
    if (paths.modulesCache.length > 0) {
      log(`generateDownloadPath: using modulesCache "${paths.modulesCache}"`);

      return [false, paths.modulesCache];
    }

    log(`generateDownloadPath: using relative "${paths.relative}"`);

    return [false, paths.relative];
  }

  /**
   * This function is used, because jest just dosnt want "os.homedir" to be mocked
   * if someone can find an way to actually mock this in an test, please change it
   */
  private static homedir(): string {
    return homedir();
  }
}
