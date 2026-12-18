/**
 * Configuration: loading, strict validation, and the bridge's own config.
 *
 * Validation is strict on purpose (unknown keys are errors). Starting with a
 * setting that silently does nothing is worse than refusing to start.
 */
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { ScheduleConfig } from "./schedule.js";

export type ServerName = "floodgate" | "shogizone";
export const SERVER_NAMES: readonly ServerName[] = ["floodgate", "shogizone"];

export type ProtocolVersion = "v121" | "v121_floodgate";

export type EngineOption =
  | { type: "check"; value: boolean }
  | { type: "spin"; value: number }
  | { type: "string" | "combo" | "filename"; value: string };

export type EngineConfig = {
  name: string;
  /** Absolute path. */
  path: string;
  options: Record<string, EngineOption>;
  enableEarlyPonder: boolean;
  engineTimeoutSeconds: number;
};

export type ServerConfig = {
  enabled: boolean;
  host: string;
  port: number;
  id: string;
  gameName: string;
  /** Secret. Never log it. */
  trip: string;
  protocolVersion: ProtocolVersion;
};

export type FloodgateConfig = ServerConfig & {
  slotMinutes: number[];
  joinWithinMinutes: number;
  minLeadSeconds: number;
  /** 0 means: never withdraw from floodgate. */
  matchGraceSeconds: number;
};

export type ShogizoneConfig = ServerConfig & {
  leaveLobbyForFloodgate: boolean;
};

export type CsaConfig = {
  tcpKeepaliveInitialDelaySeconds: number;
  blankLinePing: { initialDelay: number; interval: number } | null;
  summaryGuard: boolean;
};

export type RecordConfig = {
  save: boolean;
  /** Absolute path. */
  dir: string;
  format: string;
  fileNameTemplate: string;
  enableComment: boolean;
};

/** Timings that normally stay at their defaults. Tests shorten them. */
export type AdvancedConfig = {
  /** How often timeouts and the withdrawal rules are evaluated. */
  tickSeconds: number;
  connectTimeoutSeconds: number;
  loginTimeoutSeconds: number;
  /** Added to engineTimeoutSeconds while waiting for the bridge to connect. */
  bridgeConnectExtraSeconds: number;
  /** Time the bridge gets to exit by itself once its connection is closed. */
  exitGraceSeconds: number;
  /** Time between SIGTERM and SIGKILL. */
  killGraceSeconds: number;
  summaryTimeoutSeconds: number;
  backoffInitialSeconds: number;
  backoffMaxSeconds: number;
  keepSessionLogs: number;
};

export type Config = {
  engine: EngineConfig;
  floodgate: FloodgateConfig;
  shogizone: ShogizoneConfig;
  csa: CsaConfig;
  record: RecordConfig;
  /** Absolute path. */
  logDir: string;
  advanced: AdvancedConfig;
};

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

const RECORD_FORMATS = [".kif", ".kifu", ".ki2", ".ki2u", ".csa", ".sfen", ".jkf"];

type Raw = Record<string, unknown>;

function isPlainObject(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads keys of one mapping, collecting problems and rejecting unknown keys. */
class Section {
  private readonly seen = new Set<string>();
  private readonly raw: Raw;

  constructor(
    value: unknown,
    private readonly where: string,
    private readonly problems: string[],
  ) {
    if (value === undefined || value === null) {
      this.raw = {};
    } else if (isPlainObject(value)) {
      this.raw = value;
    } else {
      this.raw = {};
      problems.push(`${where} must be a mapping`);
    }
  }

  private name(key: string): string {
    return this.where === "" ? key : `${this.where}.${key}`;
  }

  private take(key: string): unknown {
    this.seen.add(key);
    const value = this.raw[key];
    return value === null ? undefined : value;
  }

  raw_(key: string): unknown {
    return this.take(key);
  }

  string(key: string, fallback?: string): string {
    const value = this.take(key);
    if (value === undefined) {
      if (fallback === undefined) {
        this.problems.push(`${this.name(key)} is required`);
        return "";
      }
      return fallback;
    }
    if (typeof value !== "string") {
      this.problems.push(`${this.name(key)} must be a string`);
      return fallback ?? "";
    }
    return value;
  }

  boolean(key: string, fallback: boolean): boolean {
    const value = this.take(key);
    if (value === undefined) {
      return fallback;
    }
    if (typeof value !== "boolean") {
      this.problems.push(`${this.name(key)} must be true or false`);
      return fallback;
    }
    return value;
  }

  number(
    key: string,
    fallback: number,
    range: { min: number; max: number; integer?: boolean },
  ): number {
    const value = this.take(key);
    if (value === undefined) {
      return fallback;
    }
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < range.min ||
      value > range.max ||
      (range.integer === true && !Number.isInteger(value))
    ) {
      this.problems.push(
        `${this.name(key)} must be ${range.integer === true ? "an integer" : "a number"} from ${range.min} to ${range.max}`,
      );
      return fallback;
    }
    return value;
  }

  oneOf<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
    const value = this.take(key);
    if (value === undefined) {
      return fallback;
    }
    if (typeof value !== "string" || !allowed.includes(value as T)) {
      this.problems.push(`${this.name(key)} must be one of: ${allowed.join(", ")}`);
      return fallback;
    }
    return value as T;
  }

  /** Call last: reports keys that nothing asked for. */
  finish(): void {
    for (const key of Object.keys(this.raw)) {
      if (!this.seen.has(key)) {
        this.problems.push(`${this.name(key)} is not a known setting`);
      }
    }
  }
}

function hasWhitespaceOrControl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\s\u0000-\u001f\u007f]/.test(value);
}

function parseEngineOptions(value: unknown, problems: string[]): Record<string, EngineOption> {
  const result: Record<string, EngineOption> = {};
  if (value === undefined) {
    return result;
  }
  if (!isPlainObject(value)) {
    problems.push("engine.options must be a mapping");
    return result;
  }
  for (const [name, raw] of Object.entries(value)) {
    const where = `engine.options.${name}`;
    if (/[\r\n]/.test(name) || name.trim() === "") {
      problems.push(`${where}: invalid option name`);
      continue;
    }
    if (!isPlainObject(raw)) {
      problems.push(`${where} must be a mapping with type and value`);
      continue;
    }
    const extra = Object.keys(raw).filter((k) => k !== "type" && k !== "value");
    if (extra.length > 0) {
      problems.push(`${where}.${extra[0]} is not a known setting`);
      continue;
    }
    const { type, value: v } = raw;
    if (type === "check" && typeof v === "boolean") {
      result[name] = { type, value: v };
    } else if (type === "spin" && typeof v === "number" && Number.isFinite(v)) {
      result[name] = { type, value: v };
    } else if (
      (type === "string" || type === "combo" || type === "filename") &&
      typeof v === "string" &&
      !/[\r\n]/.test(v)
    ) {
      result[name] = { type, value: v };
    } else {
      problems.push(
        `${where} must be {type: check, value: true|false}, {type: spin, value: <number>} or {type: string|combo|filename, value: <text>}`,
      );
    }
  }
  return result;
}

function parseServer(
  name: ServerName,
  section: Section,
  defaults: { host: string; gameName: string },
  env: NodeJS.ProcessEnv,
  problems: string[],
  allowMissingTripEnv: boolean,
): ServerConfig {
  const enabled = section.boolean("enabled", true);
  const host = section.string("host", defaults.host);
  const port = section.number("port", 4081, { min: 1, max: 65535, integer: true });
  const id = section.string("id", "");
  const gameName = section.string("gameName", defaults.gameName);
  let trip = section.string("trip", "");
  const tripEnv = section.string("tripEnv", "");
  const protocolVersion = section.oneOf<ProtocolVersion>("protocolVersion", "v121_floodgate", [
    "v121",
    "v121_floodgate",
  ]);
  if (tripEnv !== "") {
    if (trip !== "") {
      problems.push(`${name}: set either trip or tripEnv, not both`);
    }
    const fromEnv = env[tripEnv];
    if (fromEnv === undefined || fromEnv === "") {
      if (enabled && !allowMissingTripEnv) {
        problems.push(`${name}.tripEnv: environment variable ${tripEnv} is not set`);
      }
    } else {
      trip = fromEnv;
    }
  }
  if (enabled) {
    if (host === "" || hasWhitespaceOrControl(host)) {
      problems.push(`${name}.host must be a host name`);
    }
    if (id === "") {
      problems.push(`${name}.id is required`);
    }
    // LOGIN is "LOGIN <id> <gameName>,<trip>": none of the parts may contain
    // a separator, or the server would read a different login.
    if (hasWhitespaceOrControl(id) || id.includes(",")) {
      problems.push(`${name}.id must not contain spaces or commas`);
    }
    if (gameName === "" || hasWhitespaceOrControl(gameName) || gameName.includes(",")) {
      problems.push(`${name}.gameName must be set and must not contain spaces or commas`);
    }
    if (hasWhitespaceOrControl(trip) || trip.includes(",")) {
      problems.push(`${name}.trip must not contain spaces or commas`);
    }
  }
  return { enabled, host, port, id, gameName, trip, protocolVersion };
}

export type ParseOptions = {
  /** Directory that relative paths are resolved against. */
  baseDir: string;
  env?: NodeJS.ProcessEnv;
  /** Skip the check that the engine file exists (for `validate` on another machine and for tests). */
  skipEngineCheck?: boolean;
  /** Accept a tripEnv whose variable is not set (for commands that never log in). */
  allowMissingTripEnv?: boolean;
};

/** Validates an already parsed document. Throws ConfigError listing every problem. */
export function parseConfig(document: unknown, options: ParseOptions): Config {
  const problems: string[] = [];
  const env = options.env ?? process.env;
  const root = new Section(document, "", problems);
  if (!isPlainObject(document)) {
    throw new ConfigError(["the configuration must be a mapping"]);
  }

  const engineSection = new Section(root.raw_("engine"), "engine", problems);
  const enginePathRaw = engineSection.string("path");
  const engine: EngineConfig = {
    name: engineSection.string("name", "engine"),
    path: enginePathRaw === "" ? "" : path.resolve(options.baseDir, enginePathRaw),
    options: parseEngineOptions(engineSection.raw_("options"), problems),
    enableEarlyPonder: engineSection.boolean("enableEarlyPonder", false),
    engineTimeoutSeconds: engineSection.number("engineTimeoutSeconds", 180, {
      min: 1,
      max: 3600,
    }),
  };
  engineSection.finish();
  if (engine.path !== "" && options.skipEngineCheck !== true) {
    let ok = false;
    try {
      ok = fs.statSync(engine.path).isFile();
    } catch {
      ok = false;
    }
    if (!ok) {
      problems.push(`engine.path: no such file: ${engine.path}`);
    }
  }

  const fgSection = new Section(root.raw_("floodgate"), "floodgate", problems);
  const fgServer = parseServer(
    "floodgate",
    fgSection,
    { host: "wdoor.c.u-tokyo.ac.jp", gameName: "floodgate-300-10F" },
    env,
    problems,
    options.allowMissingTripEnv === true,
  );
  const slotMinutesRaw = fgSection.raw_("slotMinutes");
  let slotMinutes = [0, 30];
  if (slotMinutesRaw !== undefined) {
    if (
      Array.isArray(slotMinutesRaw) &&
      slotMinutesRaw.length > 0 &&
      slotMinutesRaw.every((m) => Number.isInteger(m) && m >= 0 && m <= 59)
    ) {
      slotMinutes = [...new Set(slotMinutesRaw as number[])].sort((a, b) => a - b);
    } else {
      problems.push("floodgate.slotMinutes must be a non-empty list of integers from 0 to 59");
    }
  }
  const floodgate: FloodgateConfig = {
    ...fgServer,
    slotMinutes,
    joinWithinMinutes: fgSection.number("joinWithinMinutes", 5, { min: 0, max: 60 }),
    minLeadSeconds: fgSection.number("minLeadSeconds", 60, { min: 0, max: 3600 }),
    matchGraceSeconds: fgSection.number("matchGraceSeconds", 180, { min: 0, max: 3600 }),
  };
  fgSection.finish();

  const szSection = new Section(root.raw_("shogizone"), "shogizone", problems);
  const szServer = parseServer(
    "shogizone",
    szSection,
    { host: "shogizone.com", gameName: "hayazashi-300-2F" },
    env,
    problems,
    options.allowMissingTripEnv === true,
  );
  const shogizone: ShogizoneConfig = {
    ...szServer,
    leaveLobbyForFloodgate: szSection.boolean("leaveLobbyForFloodgate", true),
  };
  szSection.finish();

  if (!floodgate.enabled && !shogizone.enabled) {
    problems.push("at least one of floodgate.enabled and shogizone.enabled must be true");
  }

  const csaSection = new Section(root.raw_("csa"), "csa", problems);
  const pingRaw = csaSection.raw_("blankLinePing");
  let blankLinePing: CsaConfig["blankLinePing"] = { initialDelay: 40, interval: 40 };
  if (pingRaw === false) {
    blankLinePing = null;
  } else if (pingRaw !== undefined) {
    const pingSection = new Section(pingRaw, "csa.blankLinePing", problems);
    blankLinePing = {
      // The CSA protocol forbids keep-alive lines more often than every 30 seconds.
      initialDelay: pingSection.number("initialDelay", 40, { min: 30, max: 3600 }),
      interval: pingSection.number("interval", 40, { min: 30, max: 3600 }),
    };
    pingSection.finish();
  }
  const csa: CsaConfig = {
    tcpKeepaliveInitialDelaySeconds: csaSection.number("tcpKeepaliveInitialDelaySeconds", 10, {
      min: 1,
      max: 3600,
    }),
    blankLinePing,
    summaryGuard: csaSection.boolean("summaryGuard", true),
  };
  csaSection.finish();

  const recordSection = new Section(root.raw_("record"), "record", problems);
  const record: RecordConfig = {
    save: recordSection.boolean("save", true),
    dir: path.resolve(options.baseDir, recordSection.string("dir", "records")),
    format: recordSection.oneOf("format", ".csa", RECORD_FORMATS),
    fileNameTemplate: recordSection.string("fileNameTemplate", "{datetime}{_title}{_sente}{_gote}"),
    enableComment: recordSection.boolean("enableComment", true),
  };
  recordSection.finish();
  if (record.fileNameTemplate.trim() === "" || /[\r\n]/.test(record.fileNameTemplate)) {
    problems.push("record.fileNameTemplate must not be empty");
  }

  const logDir = path.resolve(options.baseDir, root.string("logDir", "logs"));

  const adv = new Section(root.raw_("advanced"), "advanced", problems);
  const advanced: AdvancedConfig = {
    tickSeconds: adv.number("tickSeconds", 1, { min: 0.01, max: 10 }),
    connectTimeoutSeconds: adv.number("connectTimeoutSeconds", 20, { min: 0.1, max: 300 }),
    loginTimeoutSeconds: adv.number("loginTimeoutSeconds", 30, { min: 0.1, max: 300 }),
    bridgeConnectExtraSeconds: adv.number("bridgeConnectExtraSeconds", 30, { min: 0, max: 600 }),
    exitGraceSeconds: adv.number("exitGraceSeconds", 10, { min: 0.1, max: 300 }),
    killGraceSeconds: adv.number("killGraceSeconds", 5, { min: 0.1, max: 300 }),
    summaryTimeoutSeconds: adv.number("summaryTimeoutSeconds", 60, { min: 0.05, max: 600 }),
    backoffInitialSeconds: adv.number("backoffInitialSeconds", 10, { min: 0.01, max: 3600 }),
    backoffMaxSeconds: adv.number("backoffMaxSeconds", 300, { min: 0.01, max: 86400 }),
    keepSessionLogs: adv.number("keepSessionLogs", 200, { min: 1, max: 100000, integer: true }),
  };
  adv.finish();
  if (advanced.backoffMaxSeconds < advanced.backoffInitialSeconds) {
    problems.push("advanced.backoffMaxSeconds must not be smaller than advanced.backoffInitialSeconds");
  }

  root.finish();
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return { engine, floodgate, shogizone, csa, record, logDir, advanced };
}

/** Reads and validates a YAML (or JSON) configuration file. */
export function loadConfig(
  filePath: string,
  options: Omit<ParseOptions, "baseDir"> = {},
): Config {
  const absolute = path.resolve(filePath);
  let text: string;
  try {
    text = fs.readFileSync(absolute, "utf8");
  } catch (e) {
    throw new ConfigError([`cannot read ${absolute}: ${(e as Error).message}`]);
  }
  let document: unknown;
  try {
    // YAML is a superset of JSON, so this reads both. Duplicate keys are errors.
    document = YAML.parse(text, { uniqueKeys: true, prettyErrors: true });
  } catch (e) {
    throw new ConfigError([`cannot parse ${absolute}: ${(e as Error).message}`]);
  }
  return parseConfig(document, { ...options, baseDir: path.dirname(absolute) });
}

/** A copy that is safe to print: trips are replaced. */
export function redactConfig(config: Config): Config {
  const mask = (trip: string) => (trip === "" ? "" : "*****");
  return {
    ...config,
    floodgate: { ...config.floodgate, trip: mask(config.floodgate.trip) },
    shogizone: { ...config.shogizone, trip: mask(config.shogizone.trip) },
  };
}

export function scheduleConfigOf(
  config: Config,
  enabled: Record<ServerName, boolean>,
): ScheduleConfig {
  return {
    floodgateEnabled: enabled.floodgate,
    shogizoneEnabled: enabled.shogizone,
    slotMinutes: config.floodgate.slotMinutes,
    joinWithinMs: config.floodgate.joinWithinMinutes * 60_000,
    minLeadMs: config.floodgate.minLeadSeconds * 1000,
  };
}

/** The "password" part of LOGIN: `<gameName>` or `<gameName>,<trip>`. */
export function loginPassword(server: ServerConfig): string {
  return server.trip === "" ? server.gameName : `${server.gameName},${server.trip}`;
}

/**
 * The configuration file handed to usi-csa-bridge for one session.
 * It contains the trip, so it must be written with mode 0600.
 *
 * The bridge is pointed at the local relay. Host and port are given here and
 * never on the command line: the bridge's `--port` only accepts 1024-49151,
 * and command-line arguments are visible to other users.
 */
export function buildBridgeConfig(
  config: Config,
  server: ServerName,
  relayPort: number,
): Record<string, unknown> {
  const s = config[server];
  const serverSettings: Record<string, unknown> = {
    protocolVersion: s.protocolVersion,
    host: "127.0.0.1",
    port: relayPort,
    id: s.id,
    password: loginPassword(s),
    tcpKeepalive: { initialDelay: config.csa.tcpKeepaliveInitialDelaySeconds },
  };
  if (config.csa.blankLinePing !== null) {
    serverSettings.blankLinePing = { ...config.csa.blankLinePing };
  }
  return {
    usi: {
      name: config.engine.name,
      path: config.engine.path,
      options: config.engine.options,
      enableEarlyPonder: config.engine.enableEarlyPonder,
    },
    server: serverSettings,
    saveRecordFile: config.record.save,
    enableComment: config.record.enableComment,
    recordFileNameTemplate: config.record.fileNameTemplate,
    recordFileFormat: config.record.format,
    // One game per bridge process, and the bridge must never reconnect on its
    // own: floodzone decides where the next game is played.
    repeat: 1,
    autoRelogin: false,
    restartPlayerEveryGame: false,
  };
}
