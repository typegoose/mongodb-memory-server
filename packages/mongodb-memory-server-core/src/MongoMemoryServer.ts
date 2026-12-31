import { SpawnOptions } from 'child_process';
import { isIP } from 'node:net';
import { getFreePort, probeHost } from './util/getport';
import {
  assertion,
  generateDbName,
  uriTemplate,
  isNullOrUndefined,
  authDefault,
  statPath,
  ManagerAdvanced,
  Cleanup,
  createTmpDir,
  removeDir,
  getStorageEngine,
} from './util/utils';
import { MongoInstance, MongodOpts, MongoMemoryInstanceOpts } from './util/MongoInstance';
import { MongoBinaryOpts } from './util/MongoBinary';
import debug from 'debug';
import { EventEmitter } from 'events';
import { promises as fspromises } from 'fs';
import { MongoClient } from 'mongodb';
import { InstanceInfoError, StateError, UnknownVersionError } from './util/errors';
import * as os from 'os';
import { DryMongoBinary } from './util/DryMongoBinary';
import * as semver from 'semver';

const log = debug('MongoMS:MongoMemoryServer');

/**
 * Type with automatic options removed
 * "auth" is automatically handled and set via {@link AutomaticAuth}
 */
export type MemoryServerInstanceOpts = Omit<MongoMemoryInstanceOpts, 'auth'> & ExtraInstanceOpts;

/**
 * Extra Instance options specifically for {@link MongoMemoryServer}
 */
export interface ExtraInstanceOpts {
  /**
   * Change if port generation is enabled or not.
   *
   * If enabled and a port is set, that port is tried, if locked a new one will be generated.
   * If disabled and a port is set, only that port is tried, if locked a error will be thrown.
   * If disabled and no port is set, will act as if enabled.
   *
   * This setting will get overwritten by `start`'s `forceSamePort` parameter if set
   *
   * @default true
   */
  portGeneration?: boolean;
}

/**
 * MongoMemoryServer Stored Options
 */
export interface MongoMemoryServerOpts {
  instance?: MemoryServerInstanceOpts;
  binary?: MongoBinaryOpts;
  spawn?: SpawnOptions;
  /**
   * Defining this enables automatic user creation
   */
  auth?: AutomaticAuth;
  /**
   * Options for automatic dispose for "Explicit Resource Management"
   */
  dispose?: DisposeOptions;
}

/**
 * Options to configure `Symbol.asyncDispose` behavior
 */
export interface DisposeOptions {
  /**
   * Set whether to run the dispose hook or not.
   * Note that this only applies when `Symbol.asyncDispose` is actually called
   * @default true
   */
  enabled?: boolean;
  /**
   * Pass custom options for cleanup
   * @default { doCleanup: true, force: false }
   */
  cleanup?: Cleanup;
}

export interface AutomaticAuth {
  /**
   * Enable Automatic User creation
   * @default false
   */
  enable?: boolean;
  /**
   * Extra Users to create besides the root user
   * @default []
   */
  extraUsers?: CreateUser[];
  /**
   * mongodb-memory-server automatically creates a root user (with "root" role)
   * @default 'mongodb-memory-server-root'
   */
  customRootName?: string;
  /**
   * mongodb-memory-server automatically creates a root user with this password
   * @default 'rootuser'
   */
  customRootPwd?: string;
  /**
   * Force to run "createAuth"
   * @default false "createAuth" is normally only run when the given "dbPath" is empty (no files)
   */
  force?: boolean;
  /**
   * Custom Keyfile content to use (only has an effect in replset's)
   * Note: This is not secure, this is for test environments only!
   * @default "0123456789"
   */
  keyfileContent?: string;
}

// TODO: consider some way to not forget to add changes from "MongoMemoryInstanceOpts"
/**
 * Data used by _startUpInstance's "data" variable
 */
export interface StartupInstanceData {
  port: NonNullable<MongoMemoryInstanceOpts['port']>;
  dbPath?: MongoMemoryInstanceOpts['dbPath'];
  dbName: NonNullable<MongoMemoryInstanceOpts['dbName']>;
  ip: NonNullable<MongoMemoryInstanceOpts['ip']>;
  storageEngine: NonNullable<MongoMemoryInstanceOpts['storageEngine']>;
  replSet?: NonNullable<MongoMemoryInstanceOpts['replSet']>;
  tmpDir?: string;
  keyfileLocation?: NonNullable<MongoMemoryInstanceOpts['keyfileLocation']>;
  launchTimeout?: NonNullable<MongoMemoryInstanceOpts['launchTimeout']>;
}

/**
 * Information about the currently running instance
 */
export interface MongoInstanceData extends StartupInstanceData {
  dbPath: NonNullable<StartupInstanceData['dbPath']>;
  instance: MongoInstance;
}

/**
 * All Events for "MongoMemoryServer"
 */
export enum MongoMemoryServerEvents {
  stateChange = 'stateChange',
}

/**
 * All States for "MongoMemoryServer._state"
 */
export enum MongoMemoryServerStates {
  new = 'new',
  starting = 'starting',
  running = 'running',
  stopped = 'stopped',
}

/**
 * All MongoDB Built-in Roles
 * @see https://docs.mongodb.com/manual/reference/built-in-roles/
 */
export type UserRoles =
  | 'read'
  | 'readWrite'
  | 'dbAdmin'
  | 'dbOwner'
  | 'userAdmin'
  | 'clusterAdmin'
  | 'clusterManager'
  | 'clusterMonitor'
  | 'hostManager'
  | 'backup'
  | 'restore'
  | 'readAnyDatabase'
  | 'readWriteAnyDatabase'
  | 'userAdminAnyDatabase'
  | 'dbAdminAnyDatabase'
  | 'root'
  | string;

// copied from mongodb 5.9.1 as it has been removed for 6.0.0
export interface RoleSpecification {
  /**
   * A role grants privileges to perform sets of actions on defined resources.
   * A given role applies to the database on which it is defined and can grant access down to a collection level of granularity.
   */
  role: string;
  /** The database this user's role should effect. */
  db: string;
}

/**
 * Interface options for "db.createUser" (used for this package)
 * This interface is WITHOUT the custom options from this package
 * (Some text copied from https://docs.mongodb.com/manual/reference/method/db.createUser/#definition)
 * This interface only exists, because mongodb dosnt provide such an interface for "createUser" (or as just very basic types) as of 6.7.0
 */
export interface CreateUserMongoDB {
  /**
   * Username
   */
  createUser: string;
  /**
   * Password
   */
  pwd: string;
  /**
   * Any arbitrary information.
   * This field can be used to store any data an admin wishes to associate with this particular user.
   * @example this could be the user’s full name or employee id.
   */
  customData?: {
    [key: string]: any;
  };
  /**
   * The Roles for the user, can be an empty array
   */
  roles: string | string[] | RoleSpecification | RoleSpecification[];
  /**
   * Specify the specific SCRAM mechanism or mechanisms for creating SCRAM user credentials.
   */
  mechanisms?: ('SCRAM-SHA-1' | 'SCRAM-SHA-256')[];
  /**
   * The authentication restrictions the server enforces on the created user.
   * Specifies a list of IP addresses and CIDR ranges from which the user is allowed to connect to the server or from which the server can accept users.
   */
  authenticationRestrictions?: {
    clientSource?: string;
    serverAddress?: string;
  }[];
  /**
   * Indicates whether the server or the client digests the password.
   * "true" - The Server digests the Password
   * "false" - The Client digests the Password
   */
  digestPassword?: boolean;
}

/**
 * Interface options for "db.createUser" (used for this package)
 * This interface is WITH the custom options from this package
 * (Some text copied from https://docs.mongodb.com/manual/reference/method/db.createUser/#definition)
 */
export interface CreateUser extends CreateUserMongoDB {
  /**
   * In which Database to create this user in
   * @default 'admin' by default the "admin" database is used
   */
  database?: string;
}

export interface MongoMemoryServerGetStartOptions {
  /** Defines wheter should {@link MongoMemoryServer.createAuth} be run */
  createAuth: boolean;
  data: StartupInstanceData;
  mongodOptions: Partial<MongodOpts>;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface MongoMemoryServer extends EventEmitter {
  // Overwrite EventEmitter's definitions (to provide at least the event names)
  emit(event: MongoMemoryServerEvents, ...args: any[]): boolean;
  on(event: MongoMemoryServerEvents, listener: (...args: any[]) => void): this;
  once(event: MongoMemoryServerEvents, listener: (...args: any[]) => void): this;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class MongoMemoryServer extends EventEmitter implements ManagerAdvanced {
  /**
   * Information about the started instance
   */
  protected _instanceInfo?: MongoInstanceData;
  /**
   * General Options for this Instance
   */
  opts: MongoMemoryServerOpts;
  /**
   * The Current State of this instance
   */
  protected _state: MongoMemoryServerStates = MongoMemoryServerStates.new;
  /**
   * Original Auth Configuration (this.opts can be changed if stopped, but auth cannot be changed here)
   */
  readonly auth?: Required<AutomaticAuth>;

  /**
   * Create a Mongo-Memory-Sever Instance
   * @param opts Mongo-Memory-Sever Options
   */
  constructor(opts?: MongoMemoryServerOpts) {
    super();
    this.opts = { ...opts };

    // instance option "auth" will be automatically set and handled via AutomaticAuth
    if ('auth' in (this.opts.instance ?? {})) {
      log('opts.instance.auth was defined, but will be set automatically, ignoring');
      delete (this.opts.instance as MongoMemoryInstanceOpts | undefined)?.auth;
    }

    if (this.opts.auth?.enable === true) {
      // assign defaults
      this.auth = authDefault(this.opts.auth);
    }
  }

  /**
   * Create a Mongo-Memory-Sever Instance that can be awaited
   * @param opts Mongo-Memory-Sever Options
   */
  static async create(opts?: MongoMemoryServerOpts): Promise<MongoMemoryServer> {
    log('create: Called .create() method');
    const instance = new MongoMemoryServer({ ...opts });
    await instance.start();

    return instance;
  }

  /**
   * Start the Mongod Instance
   * @param forceSamePort Force to use the port defined in `options.instance` (disabled port generation)
   * @throws if state is not "new" or "stopped"
   */
  async start(forceSamePort?: boolean): Promise<void> {
    this.debug('start: Called .start() method');

    switch (this._state) {
      case MongoMemoryServerStates.new:
      case MongoMemoryServerStates.stopped:
        break;
      case MongoMemoryServerStates.running:
      case MongoMemoryServerStates.starting:
      default:
        throw new StateError(
          [MongoMemoryServerStates.new, MongoMemoryServerStates.stopped],
          this.state
        );
    }

    assertion(
      isNullOrUndefined(this._instanceInfo?.instance.mongodProcess),
      new Error('Cannot start because "instance.mongodProcess" is already defined!')
    );

    this.stateChange(MongoMemoryServerStates.starting);

    await this._startUpInstance(forceSamePort).catch(async (err) => {
      // add error information on macos-arm because "spawn Unknown system error -86" does not say much
      if (err instanceof Error && err.message?.includes('spawn Unknown system error -86')) {
        if (os.platform() === 'darwin' && os.arch() === 'arm64') {
          err.message += err.message += ', Is Rosetta Installed and Setup correctly?';
        }
      }

      if (!debug.enabled('MongoMS:MongoMemoryServer')) {
        console.warn(
          'Starting the MongoMemoryServer Instance failed, enable debug log for more information. Error:\n',
          err
        );
      }

      this.debug('_startUpInstance threw a Error: ', err);

      await this.stop({ doCleanup: false, force: false }); // still try to close the instance that was spawned, without cleanup for investigation

      this.stateChange(MongoMemoryServerStates.stopped);

      throw err;
    });

    this.stateChange(MongoMemoryServerStates.running);
    this.debug('start: Instance fully Started');
  }

  /**
   * Change "this._state" to "newState" and emit "stateChange" with "newState"
   * @param newState The new State to set & emit
   */
  protected stateChange(newState: MongoMemoryServerStates): void {
    this._state = newState;
    this.emit(MongoMemoryServerEvents.stateChange, newState);
  }

  /**
   * Debug-log with template applied
   * @param msg The Message to log
   */
  protected debug(msg: string, ...extra: unknown[]): void {
    const port = this._instanceInfo?.port ?? 'unknown';
    log(`Mongo[${port}]: ${msg}`, ...extra);
  }

  /**
   * Check if mongod can choose the port itself (`--port 0`)
   */
  protected canUsePortZero(): boolean {
    const { ip = '127.0.0.1', args = [] } = this.opts.instance ?? {};

    // mongod refuses to use port "0" if it listens on multiple addresses.
    // This includes a ip list, a hostname or "*".
    // A custom socket directory needs a known port, because mongod names the socket after the given port,
    // and mongod would name it "mongodb-0.sock", which is not compatible with multiple servers.
    return isIP(ip) !== 0 && !args.some((arg) => arg.startsWith('--unixSocketPrefix'));
  }

  /**
   * Find a new unlocked port
   * @param port A User defined default port
   * @returns A free port, or "0" if mongod should choose the port itself
   */
  protected async getNewPort(port?: number): Promise<number> {
    // a port found by probing can be taken by another process before mongod binds to it
    if (!port && this.canUsePortZero()) {
      return 0;
    }

    const newPort = await getFreePort(port, undefined, probeHost(this.opts.instance?.ip));

    // only log this message if a custom port was provided
    if (port != newPort && typeof port === 'number') {
      this.debug(`getNewPort: starting with port "${newPort}", since "${port}" was locked`);
    }

    return newPort;
  }

  /**
   * Construct Instance Starting Options
   * @param forceSamePort Force to use the port defined in `options.instance` (disabled port generation)
   */
  protected async getStartOptions(
    forceSamePort: boolean = false
  ): Promise<MongoMemoryServerGetStartOptions> {
    this.debug(`getStartOptions: forceSamePort: ${forceSamePort}`);
    /** Shortcut to this.opts.instance */
    const instOpts = this.opts.instance ?? {};
    /**
     * This variable is used for determining if "createAuth" should be run
     */
    // the following eslint lint seems to be a false positive?
    // eslint-disable-next-line no-useless-assignment
    let isNew: boolean = true;

    const opts = await DryMongoBinary.generateOptions(this.opts.binary);
    let storageEngine = instOpts.storageEngine;

    // try to convert a string to a valid semver, like "v6.0-latest" (compiles to "6.0.0")
    // use "0.0.0" as a fallback to have a valid semver for later checks, but warn on invalid
    const coercedVersion = semver.coerce(opts.version) ?? new semver.SemVer('0.0.0');

    // warn on invalid version here, a invalid version will be thrown in MongoBinaryDownloadUrl if downloading
    if (semver.eq(coercedVersion, '0.0.0')) {
      console.warn(new UnknownVersionError(opts.version));
    }

    storageEngine = getStorageEngine(storageEngine, coercedVersion);

    // use pre-defined port if available, otherwise generate a new port
    let port = typeof instOpts.port === 'number' ? instOpts.port : undefined;

    // if "forceSamePort" is not true, and get a available port
    if (!forceSamePort || isNullOrUndefined(port)) {
      port = await this.getNewPort(port);
    }

    // consider directly using "this.opts.instance", to pass through all options, even if not defined in "StartupInstanceData"
    const data: StartupInstanceData = {
      port: port,
      dbName: generateDbName(instOpts.dbName),
      ip: instOpts.ip ?? '127.0.0.1',
      storageEngine: storageEngine,
      replSet: instOpts.replSet,
      dbPath: instOpts.dbPath,
      tmpDir: undefined,
      keyfileLocation: instOpts.keyfileLocation,
      launchTimeout: instOpts.launchTimeout,
    };

    if (isNullOrUndefined(this._instanceInfo)) {
      // create a tmpDir instance if no "dbPath" is given
      if (!data.dbPath) {
        data.tmpDir = await createTmpDir('mongo-mem-');
        data.dbPath = data.tmpDir;

        isNew = true; // just to ensure "isNew" is "true" because a new temporary directory got created
      } else {
        this.debug(
          `getStartOptions: Checking if "${data.dbPath}}" (no new tmpDir) already has data`
        );
        const files = await fspromises.readdir(data.dbPath);

        isNew = files.length === 0; // if there are no files in the directory, assume that the database is new
      }
    } else {
      isNew = false;
    }

    const enableAuth: boolean = this.authObjectEnable();

    const createAuth: boolean =
      enableAuth && // re-use all the checks from "enableAuth"
      !isNullOrUndefined(this.auth) && // needs to be re-checked because typescript complains
      (this.auth.force || isNew) && // check that either "isNew" or "this.auth.force" is "true"
      !instOpts.replSet; // dont run "createAuth" when its a replset, it will be run by the replset controller

    return {
      data: data,
      createAuth: createAuth,
      mongodOptions: {
        instance: {
          ...data,
          args: instOpts.args,
          auth: enableAuth,
        },
        binary: this.opts.binary,
        spawn: this.opts.spawn,
      },
    };
  }

  /**
   * Internal Function to start an instance
   * @param forceSamePort Force to use the port defined in `options.instance` (disabled port generation)
   * @private
   */
  async _startUpInstance(forceSamePort?: boolean): Promise<void> {
    this.debug('_startUpInstance: Called MongoMemoryServer._startUpInstance() method');

    const useSamePort = forceSamePort ?? !(this.opts.instance?.portGeneration ?? true);

    if (!isNullOrUndefined(this._instanceInfo)) {
      this.debug('_startUpInstance: "instanceInfo" already defined, reusing instance');

      if (!useSamePort) {
        const newPort = await this.getNewPort(this._instanceInfo.port);
        this._instanceInfo.instance.instanceOpts.port = newPort;
        this._instanceInfo.port = newPort;
      }

      await this._instanceInfo.instance.start();

      return;
    }

    const { mongodOptions, createAuth, data } = await this.getStartOptions(useSamePort);
    this.debug(`_startUpInstance: Creating new MongoDB instance with options:`, mongodOptions);

    let instance: MongoInstance;
    try {
      instance = await MongoInstance.create(mongodOptions);
    } catch (err) {
      if (!isNullOrUndefined(data.tmpDir)) {
        await removeDir(data.tmpDir);
      }

      throw err;
    }

    // with port "0", the actual port is only known after the instance has started
    if (data.port === 0) {
      data.port = instance.instanceOpts.port ?? data.port;
    }

    this._instanceInfo = {
      ...data,
      dbPath: data.dbPath as string, // because otherwise the types would be incompatible
      instance,
    };

    // log after "_instanceInfo" is set so that the port shows up in the message
    this.debug(`_startUpInstance: Instance Started, createAuth: "${createAuth}"`);

    // always set the "extraConnectionOptions" when "auth" is enabled, regardless of if "createAuth" gets run
    if (
      this.authObjectEnable() &&
      mongodOptions.instance?.auth === true &&
      !isNullOrUndefined(this.auth) // extra check again for typescript, because it cant reuse checks from "enableAuth" yet
    ) {
      instance.extraConnectionOptions = {
        authSource: 'admin',
        authMechanism: 'SCRAM-SHA-256',
        auth: {
          username: this.auth.customRootName,
          password: this.auth.customRootPwd,
        },
      };
    }

    // "isNullOrUndefined" because otherwise typescript complains about "this.auth" possibly being not defined
    if (!isNullOrUndefined(this.auth) && createAuth) {
      this.debug(`_startUpInstance: Running "createAuth" (force: "${this.auth.force}")`);
      await this.createAuth(data);
    }
  }

  /**
   * Stop the current In-Memory Instance
   * @param cleanupOptions Set how to run ".cleanup", by default only `{ doCleanup: true }` is used
   */
  async stop(cleanupOptions?: Cleanup): Promise<boolean> {
    this.debug('stop: Called .stop() method');

    /** Default to cleanup temporary, but not custom dbpaths */
    let cleanup: Cleanup = { doCleanup: true, force: false };

    // handle the new way of setting what and how to cleanup
    if (typeof cleanupOptions === 'object') {
      cleanup = cleanupOptions;
    }

    // just return "true" if there was never an instance
    if (isNullOrUndefined(this._instanceInfo)) {
      this.debug('stop: "instanceInfo" is not defined (never ran?)');

      return false;
    }

    if (this._state === MongoMemoryServerStates.stopped) {
      this.debug('stop: state is "stopped", trying to stop / kill anyway');
    }

    this.debug(
      `stop: Stopping MongoDB server on port ${this._instanceInfo.port} with pid ${this._instanceInfo.instance?.mongodProcess?.pid}` // "undefined" would say more than ""
    );
    await this._instanceInfo.instance.stop();

    this.stateChange(MongoMemoryServerStates.stopped);

    if (cleanup.doCleanup) {
      await this.cleanup(cleanup);
    }

    return true;
  }

  /**
   * Remove the defined dbPath
   * @param options Set how to run a cleanup, by default `{ doCleanup: true }` is used
   * @throws If "state" is not "stopped"
   * @throws If "instanceInfo" is not defined
   * @throws If an fs error occured
   */
  async cleanup(options?: Cleanup): Promise<void> {
    assertionIsMMSState(MongoMemoryServerStates.stopped, this.state);

    /** Default to doing cleanup, but not forcing it */
    let cleanup: Cleanup = { doCleanup: true, force: false };

    // handle the new way of setting what and how to cleanup
    if (typeof options === 'object') {
      cleanup = options;
    }

    this.debug(`cleanup:`, cleanup);

    // dont do cleanup, if "doCleanup" is false
    if (!cleanup.doCleanup) {
      this.debug('cleanup: "doCleanup" is set to false');

      return;
    }

    if (isNullOrUndefined(this._instanceInfo)) {
      this.debug('cleanup: "instanceInfo" is undefined');

      return;
    }

    assertion(
      isNullOrUndefined(this._instanceInfo.instance.mongodProcess),
      new Error('Cannot cleanup because "instance.mongodProcess" is still defined')
    );

    const tmpDir = this._instanceInfo.tmpDir;

    if (!isNullOrUndefined(tmpDir)) {
      this.debug(`cleanup: removing tmpDir at ${tmpDir}`);
      await removeDir(tmpDir);
    }

    if (cleanup.force) {
      const dbPath: string = this._instanceInfo.dbPath;
      const res = await statPath(dbPath);

      if (isNullOrUndefined(res)) {
        this.debug(`cleanup: force is true, but path "${dbPath}" dosnt exist anymore`);
      } else {
        assertion(res.isDirectory(), new Error('Defined dbPath is not a directory'));

        await removeDir(dbPath);
      }
    }

    this.stateChange(MongoMemoryServerStates.new); // reset "state" to new, because the dbPath got removed
    this._instanceInfo = undefined;
  }

  /**
   * Get Information about the currently running instance, if it is not running it returns "undefined"
   */
  get instanceInfo(): MongoInstanceData | undefined {
    return this._instanceInfo;
  }

  /**
   * Get Current state of this class
   */
  get state(): MongoMemoryServerStates {
    return this._state;
  }

  /**
   * Ensure that the instance is running
   * -> throws if instance cannot be started
   */
  async ensureInstance(): Promise<MongoInstanceData> {
    this.debug('ensureInstance: Called .ensureInstance() method');

    switch (this._state) {
      case MongoMemoryServerStates.running:
        if (this._instanceInfo) {
          return this._instanceInfo;
        }

        throw new InstanceInfoError('MongoMemoryServer.ensureInstance (state: running)');
      case MongoMemoryServerStates.new:
      case MongoMemoryServerStates.stopped:
        break;
      case MongoMemoryServerStates.starting:
        return new Promise((res, rej) =>
          this.once(MongoMemoryServerEvents.stateChange, (state) => {
            if (state != MongoMemoryServerStates.running) {
              rej(
                new Error(
                  `"ensureInstance" waited for "running" but got a different state: "${state}"`
                )
              );

              return;
            }

            // this assertion is mainly for types (typescript otherwise would complain that "_instanceInfo" might be "undefined")
            assertion(
              !isNullOrUndefined(this._instanceInfo),
              new Error('InstanceInfo is undefined!')
            );

            res(this._instanceInfo);
          })
        );
      default:
        throw new StateError(
          [
            MongoMemoryServerStates.running,
            MongoMemoryServerStates.new,
            MongoMemoryServerStates.stopped,
            MongoMemoryServerStates.starting,
          ],
          this.state
        );
    }

    this.debug('ensureInstance: no running instance, calling "start()" command');
    await this.start();
    this.debug('ensureInstance: "start()" command was succesfully resolved');

    // check again for 1. Typescript-type reasons and 2. if .start failed to throw an error
    assertion(
      !!this._instanceInfo,
      new InstanceInfoError('MongoMemoryServer.ensureInstance (after starting)')
    );

    return this._instanceInfo;
  }

  /**
   * Generate the Connection string used by mongodb
   * @param otherDb add a database into the uri (in mongodb its the auth database, in mongoose its the default database for models)
   * @param otherIp change the ip in the generated uri, default will otherwise always be "127.0.0.1"
   * @throws if state is not "running" (or "starting")
   * @throws if a server doesnt have "instanceInfo.port" defined
   * @returns a valid mongo URI, by the definition of https://docs.mongodb.com/manual/reference/connection-string/
   */
  getUri(otherDb?: string, otherIp?: string): string {
    this.debug('getUri:', this.state, otherDb, otherIp);

    switch (this.state) {
      case MongoMemoryServerStates.running:
      case MongoMemoryServerStates.starting:
        break;
      case MongoMemoryServerStates.stopped:
      default:
        throw new StateError(
          [MongoMemoryServerStates.running, MongoMemoryServerStates.starting],
          this.state
        );
    }

    assertionInstanceInfo(this._instanceInfo);

    return uriTemplate(otherIp || '127.0.0.1', this._instanceInfo.port, generateDbName(otherDb));
  }

  /**
   * Create the Root user and additional users using the [localhost exception](https://www.mongodb.com/docs/manual/core/localhost-exception/#std-label-localhost-exception)
   * This Function assumes "this.opts.auth" is already processed into "this.auth"
   * @param data Used to get "ip" and "port"
   * @param serverCount Number of servers in the replica set, used for writeConcern
   * @internal
   */
  async createAuth(data: StartupInstanceData, serverCount: number = 1): Promise<void> {
    assertion(
      !isNullOrUndefined(this.auth),
      new Error('"createAuth" got called, but "this.auth" is undefined!')
    );
    assertionInstanceInfo(this._instanceInfo);
    this.debug('createAuth: options:', this.auth);
    // pass "os" explicitly, the driver's dynamic import of it fails in jest (https://jira.mongodb.org/browse/NODE-7832)
    let con: MongoClient = await MongoClient.connect(uriTemplate(data.ip, data.port, 'admin'), {
      runtimeAdapters: { os },
    });

    try {
      let db = con.db('admin'); // just to ensure it is actually the "admin" database AND to have the "Db" data

      // Create the root user
      this.debug(`createAuth: Creating Root user, name: "${this.auth.customRootName}"`);
      await db.command({
        createUser: this.auth.customRootName,
        pwd: this.auth.customRootPwd,
        mechanisms: ['SCRAM-SHA-256'],
        customData: {
          createdBy: 'mongodb-memory-server',
          as: 'ROOTUSER',
        },
        roles: ['root'],
        // "writeConcern" is needed, otherwise replset servers might fail with "auth failed: such user does not exist"
        writeConcern: {
          // emulate a write concern of "all", as that does not natively exist
          w: serverCount,
        },
      } as CreateUserMongoDB);

      if (this.auth.extraUsers.length > 0) {
        this.debug(`createAuth: Creating "${this.auth.extraUsers.length}" Custom Users`);
        this.auth.extraUsers.sort((a, b) => {
          if (a.database === 'admin') {
            return -1; // try to make all "admin" at the start of the array
          }

          return a.database === b.database ? 0 : 1; // "0" to sort all databases that are the same after each other, and "1" to for pushing it back
        });

        // reconnecting the database because the root user now exists and the "localhost exception" only allows the first user
        await con.close();
        con = await MongoClient.connect(this.getUri('admin'), {
          runtimeAdapters: { os },
          ...this._instanceInfo.instance.extraConnectionOptions,
        });
        db = con.db('admin');

        for (const user of this.auth.extraUsers) {
          user.database = isNullOrUndefined(user.database) ? 'admin' : user.database;

          // just to have not to call "con.db" everytime in the loop if its the same
          if (user.database !== db.databaseName) {
            db = con.db(user.database);
          }

          this.debug('createAuth: Creating User: ', user);
          await db.command({
            createUser: user.createUser,
            pwd: user.pwd,
            customData: {
              ...user.customData,
              createdBy: 'mongodb-memory-server',
              as: 'EXTRAUSER',
            },
            roles: user.roles,
            authenticationRestrictions: user.authenticationRestrictions ?? [],
            mechanisms: user.mechanisms ?? ['SCRAM-SHA-256'],
            digestPassword: user.digestPassword ?? true,
            // "writeConcern" is needced, otherwise replset servers might fail with "auth failed: such user does not exist"
            writeConcern: {
              w: serverCount,
            },
          } as CreateUserMongoDB);
        }
      }
    } finally {
      // close connection in any case (even if throwing a error or being successfull)
      await con.close();
    }
  }

  /**
   * Helper function to determine if the "auth" object is set and not to be disabled
   * This function expectes to be run after the auth object has been transformed to a object
   * @returns "true" when "auth" should be enabled
   */
  protected authObjectEnable(): boolean {
    if (isNullOrUndefined(this.auth)) {
      return false;
    }

    return typeof this.auth.enable === 'boolean' // if "this._replSetOpts.auth.enable" is defined, use that
      ? this.auth.enable
      : false; // if "this._replSetOpts.auth.enable" is not defined, default to false
  }

  // Symbol for "Explicit Resource Management"
  async [Symbol.asyncDispose]() {
    if (this.opts.dispose?.enabled ?? true) {
      await this.stop(this.opts.dispose?.cleanup);
    }
  }
}

export default MongoMemoryServer;

/**
 * This function is to de-duplicate code
 * -> this couldnt be included in the class, because "asserts this.instanceInfo" is not allowed
 * @param val this.instanceInfo
 */
function assertionInstanceInfo(val: unknown): asserts val is MongoInstanceData {
  assertion(!isNullOrUndefined(val), new Error('"instanceInfo" is undefined'));
}

/**
 * Helper function to de-duplicate state checking for "MongoMemoryServerStates"
 * @param wantedState The State that is wanted
 * @param currentState The current State ("this._state")
 */
function assertionIsMMSState(
  wantedState: MongoMemoryServerStates,
  currentState: MongoMemoryServerStates
): void {
  assertion(currentState === wantedState, new StateError([wantedState], currentState));
}
