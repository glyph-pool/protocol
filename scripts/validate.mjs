#!/usr/bin/env node
/**
 * Dependency-free integrity check for this repository.
 *
 * Usage: node scripts/validate.mjs
 *
 * It validates:
 * - every schema and fixture parses as JSON;
 * - schema $id/$schema values and the message registry agree with the files;
 * - fixture directions match the registry;
 * - every fixture envelope/payload validates against its named JSON Schema;
 * - cross-field rules JSON Schema cannot express, and fixture metadata;
 * - fixture index hashes, covers, mandatory flags, and file set are exact;
 * - each msgpack.hex is the canonical MessagePack encoding of the fixture JSON
 *   projection, while valid non-canonical widths still decode;
 * - constructed negative envelope, payload, and MessagePack inputs are
 *   rejected (never stored as fixture files).
 *
 * The JSON Schema evaluator below intentionally supports only the keywords used
 * by this repository. It is not a general-purpose validator.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCHEMA_DIR = join(ROOT, "schemas");
const FIXTURE_DIR = join(ROOT, "fixtures");
const SPEC_DIR = join(ROOT, "spec");
const MAX_FRAME_BYTES = 262_144;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const UINT64_MAX = (1n << 64n) - 1n;
const UINT64_DECIMAL = /^(0|[1-9][0-9]{0,19})$/;
const ANN_BYTES = 34_816;

const errors = [];
function fail(message) {
  errors.push(message);
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`${relative(ROOT, path)}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
function same(left, right) {
  if (left === right) return true;
  if (typeof left === "number" && typeof right === "number") {
    return Object.is(left, right);
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => same(value, right[index]));
  }
  if (left && right && typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && same(left[key], right[key]),
    );
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Minimal JSON Schema 2020-12 evaluator                                      */
/* -------------------------------------------------------------------------- */

function isType(value, type) {
  switch (type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function validate(schema, value, path = "$") {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: no value is allowed`];
  const found = [];

  if (schema.const !== undefined && !same(schema.const, value)) {
    found.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum !== undefined && !schema.enum.some((entry) => same(entry, value))) {
    found.push(`${path}: value is not in the enum`);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => isType(value, type))) {
      found.push(`${path}: expected type ${types.join("|")}`);
      return found;
    }
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      found.push(`${path}: string is shorter than ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      found.push(`${path}: string is longer than ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      found.push(`${path}: string does not match ${schema.pattern}`);
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      found.push(`${path}: number is below ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      found.push(`${path}: number is above ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      found.push(`${path}: more than ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true) {
      for (let index = 0; index < value.length; index += 1) {
        for (let other = index + 1; other < value.length; other += 1) {
          if (same(value[index], value[other])) {
            found.push(`${path}: items ${index} and ${other} are not unique`);
          }
        }
      }
    }
    if (schema.items !== undefined) {
      value.forEach((entry, index) => {
        found.push(...validate(schema.items, entry, `${path}[${index}]`));
      });
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const properties = schema.properties ?? {};
    const required = schema.required ?? [];
    for (const key of required) {
      if (!Object.hasOwn(value, key)) found.push(`${path}.${key}: required property is missing`);
    }
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) {
      found.push(`${path}: more than ${schema.maxProperties} properties`);
    }
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        found.push(...validate(properties[key], entry, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        found.push(`${path}.${key}: additional property is not allowed`);
      } else if (
        schema.additionalProperties !== undefined &&
        schema.additionalProperties !== true
      ) {
        found.push(...validate(schema.additionalProperties, entry, `${path}.${key}`));
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const entry of schema.allOf) found.push(...validate(entry, value, path));
  }
  if (schema.if !== undefined) {
    const condition = validate(schema.if, value, path);
    if (condition.length === 0 && schema.then !== undefined) {
      found.push(...validate(schema.then, value, path));
    }
    if (condition.length !== 0 && schema.else !== undefined) {
      found.push(...validate(schema.else, value, path));
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((entry) => validate(entry, value, path).length === 0);
    if (matches.length !== 1) {
      found.push(`${path}: expected exactly one oneOf match, got ${matches.length}`);
    }
  }

  return found;
}

/* -------------------------------------------------------------------------- */
/* Cross-field constraints JSON Schema 2020-12 cannot express                 */
/* -------------------------------------------------------------------------- */

function isUint64Decimal(value) {
  return (
    typeof value === "string" && UINT64_DECIMAL.test(value) && BigInt(value) <= UINT64_MAX
  );
}

/**
 * Applies the normative constraints that are stated in prose and repeated as
 * cross-field notes in the schemas but are outside the JSON Schema keyword
 * set (comparisons between fields, big-integer bounds, value uniqueness).
 */
function semanticErrors(type, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const found = [];

  switch (type) {
    case "welcome": {
      const heartbeat = payload.heartbeat;
      if (
        heartbeat &&
        typeof heartbeat === "object" &&
        Number.isInteger(heartbeat.intervalMs) &&
        Number.isInteger(heartbeat.timeoutMs) &&
        heartbeat.timeoutMs < heartbeat.intervalMs * 2
      ) {
        found.push("heartbeat.timeoutMs must be at least 2 x heartbeat.intervalMs");
      }
      const capabilities = Array.isArray(payload.capabilities) ? payload.capabilities : [];
      const grantsResume = capabilities.includes("gpp/resume-1");
      const hasResumeToken = payload.resumeToken !== undefined;
      if (grantsResume !== hasResumeToken) {
        found.push("welcome.resumeToken must be present iff gpp/resume-1 is granted");
      }
      if (payload.resumed === true && !grantsResume) {
        found.push("welcome.resumed may be true only when gpp/resume-1 is granted");
      }
      break;
    }
    case "epoch": {
      if (
        Number.isInteger(payload.startsAt) &&
        Number.isInteger(payload.endsAt) &&
        payload.endsAt <= payload.startsAt
      ) {
        found.push("epoch.endsAt must be after epoch.startsAt");
      }
      break;
    }
    case "job": {
      if (
        Number.isInteger(payload.issuedAt) &&
        Number.isInteger(payload.deadline) &&
        payload.deadline <= payload.issuedAt
      ) {
        found.push("job.deadline must be after job.issuedAt");
      }
      const nonce = payload.nonce;
      if (nonce && typeof nonce === "object") {
        if (!isUint64Decimal(nonce.min)) found.push("job.nonce.min must be a uint64 decimal string");
        if (!isUint64Decimal(nonce.max)) found.push("job.nonce.max must be a uint64 decimal string");
        if (
          isUint64Decimal(nonce.min) &&
          isUint64Decimal(nonce.max) &&
          BigInt(nonce.min) > BigInt(nonce.max)
        ) {
          found.push("job.nonce.min must not exceed job.nonce.max");
        }
      }
      const walk = payload.walk;
      if (walk !== undefined) {
        if (!walk || typeof walk !== "object" || Array.isArray(walk)) {
          found.push("job.walk must be an object");
        } else {
          if (!isUint64Decimal(walk.salt)) {
            found.push("job.walk.salt must be a uint64 decimal string");
          }
          const arms = walk.arms;
          if (!Array.isArray(arms) || arms.length < 1 || arms.length > 32) {
            found.push("job.walk.arms must have 1..32 entries");
          } else {
            arms.forEach((arm, index) => {
              if (!Array.isArray(arm) || arm.length !== 3) {
                found.push(`job.walk.arms[${index}] must be [L, K, weight]`);
                return;
              }
              const [l, k, weight] = arm;
              if (!Number.isInteger(l) || l < 1 || l > 10) {
                found.push(`job.walk.arms[${index}] L must be an integer 1..10`);
              }
              if (!Number.isInteger(k) || k < 0 || k > 255) {
                found.push(`job.walk.arms[${index}] K must be an integer 0..255`);
              }
              if (!Number.isInteger(weight) || weight < 1) {
                found.push(`job.walk.arms[${index}] weight must be a positive integer`);
              }
            });
          }
          const hasCut = Object.hasOwn(walk, "cut");
          const hasCutSteps = Object.hasOwn(walk, "cutSteps");
          if (hasCut !== hasCutSteps) {
            found.push("job.walk.cut and job.walk.cutSteps must both be present or both absent");
          }
          if (hasCut) {
            const cut = walk.cut;
            if (!Array.isArray(cut) || cut.length < 1 || cut.length > 3072) {
              found.push("job.walk.cut must have 1..3072 slots");
            } else {
              const seen = new Set();
              for (const slot of cut) {
                if (!Number.isInteger(slot) || slot < 0 || slot > 3071) {
                  found.push("job.walk.cut slots must be integers 0..3071");
                  break;
                }
                if (seen.has(slot)) {
                  found.push("job.walk.cut slots must be unique");
                  break;
                }
                seen.add(slot);
              }
            }
          }
          if (hasCutSteps) {
            const steps = walk.cutSteps;
            if (!Number.isInteger(steps) || steps < 1 || steps > 1000) {
              found.push("job.walk.cutSteps must be an integer 1..1000");
            }
          }
        }
      }
      break;
    }
    case "share": {
      if (!isUint64Decimal(payload.nonce)) {
        found.push("share.nonce must be a uint64 decimal string");
      }
      break;
    }
    case "hashrate": {
      if (Array.isArray(payload.devices)) {
        const seen = new Set();
        for (const device of payload.devices) {
          if (!device || typeof device !== "object" || typeof device.id !== "string") continue;
          if (seen.has(device.id)) found.push(`duplicate hashrate device id ${device.id}`);
          seen.add(device.id);
        }
      }
      break;
    }
    case "verdict": {
      if (
        payload.provider &&
        typeof payload.provider === "object" &&
        typeof payload.provider.status === "string" &&
        payload.provider.status !== payload.status
      ) {
        found.push("verdict.provider.status must agree with verdict.status");
      }
      break;
    }
    default:
      break;
  }
  return found;
}

/* -------------------------------------------------------------------------- */
/* Canonical MessagePack profile                                              */
/* -------------------------------------------------------------------------- */

const MAX_DEPTH = 8;
const MAX_MAP_ENTRIES = 64;
const MAX_ARRAY_ENTRIES = 4096;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = -MAX_SAFE - 1n;

class MessagePackError extends Error {}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }
  need(length) {
    if (this.offset + length > this.bytes.length) {
      throw new MessagePackError("truncated MessagePack value");
    }
  }
  uint8() {
    this.need(1);
    return this.bytes[this.offset++];
  }
  view(length) {
    this.need(length);
    const view = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return view;
  }
  readValue(depth = 1) {
    if (depth > MAX_DEPTH) throw new MessagePackError(`depth exceeds ${MAX_DEPTH}`);
    const code = this.uint8();
    if (code <= 0x7f) return code;
    if (code >= 0xe0) return code - 0x100;
    if (code >= 0x80 && code <= 0x8f) return this.readMap(code & 0x0f, depth);
    if (code >= 0x90 && code <= 0x9f) return this.readArray(code & 0x0f, depth);
    if (code >= 0xa0 && code <= 0xbf) return this.readString(code & 0x1f);
    switch (code) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.view(this.uint8());
      case 0xc5:
        return this.view(this.uint16());
      case 0xc6:
        return this.view(this.uint32());
      case 0xc9:
      case 0xca:
      case 0xcb:
      case 0xc7:
      case 0xc8:
      case 0xd4:
      case 0xd5:
      case 0xd6:
      case 0xd7:
      case 0xd8:
        throw new MessagePackError("floats and extension types are forbidden");
      case 0xcc:
        return this.uint8();
      case 0xcd:
        return this.uint16();
      case 0xce:
        return this.uint32();
      case 0xcf: {
        this.need(8);
        const value = this.bytes.readBigUInt64BE(this.offset);
        this.offset += 8;
        return value <= MAX_SAFE ? Number(value) : value;
      }
      case 0xd0: {
        const value = this.uint8();
        return value > 0x7f ? value - 0x100 : value;
      }
      case 0xd1: {
        this.need(2);
        const value = this.bytes.readInt16BE(this.offset);
        this.offset += 2;
        return value;
      }
      case 0xd2: {
        this.need(4);
        const value = this.bytes.readInt32BE(this.offset);
        this.offset += 4;
        return value;
      }
      case 0xd3: {
        this.need(8);
        const value = this.bytes.readBigInt64BE(this.offset);
        this.offset += 8;
        return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value;
      }
      case 0xd9:
        return this.readString(this.uint8());
      case 0xda:
        return this.readString(this.uint16());
      case 0xdb:
        return this.readString(this.uint32());
      case 0xdc:
        return this.readArray(this.uint16(), depth);
      case 0xdd:
        return this.readArray(this.uint32(), depth);
      case 0xde:
        return this.readMap(this.uint16(), depth);
      case 0xdf:
        return this.readMap(this.uint32(), depth);
      case 0xc1:
      default:
        throw new MessagePackError(`unsupported MessagePack code 0x${code.toString(16)}`);
    }
  }
  uint16() {
    this.need(2);
    const value = this.bytes.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }
  uint32() {
    this.need(4);
    const value = this.bytes.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }
  readString(length) {
    const bytes = this.view(length);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new MessagePackError("invalid UTF-8 string");
    }
  }
  readMap(entries, depth) {
    if (entries > MAX_MAP_ENTRIES) throw new MessagePackError("map exceeds entry cap");
    const map = {};
    for (let index = 0; index < entries; index += 1) {
      const key = this.readValue(depth + 1);
      if (typeof key !== "string") throw new MessagePackError("map keys must be strings");
      if (Object.hasOwn(map, key)) throw new MessagePackError(`duplicate map key ${key}`);
      map[key] = this.readValue(depth + 1);
    }
    return map;
  }
  readArray(entries, depth) {
    if (entries > MAX_ARRAY_ENTRIES) throw new MessagePackError("array exceeds entry cap");
    const array = [];
    for (let index = 0; index < entries; index += 1) array.push(this.readValue(depth + 1));
    return array;
  }
}

function decodeDocument(bytes) {
  const reader = new Reader(bytes);
  const value = reader.readValue();
  if (reader.offset !== bytes.length) throw new MessagePackError("trailing bytes");
  return value;
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

class Writer {
  constructor() {
    this.parts = [];
  }
  push(bytes) {
    this.parts.push(bytes);
  }
  write(value, depth = 1) {
    if (depth > MAX_DEPTH) throw new MessagePackError(`depth exceeds ${MAX_DEPTH}`);
    if (value === null) return this.push(Buffer.from([0xc0]));
    if (value === false) return this.push(Buffer.from([0xc2]));
    if (value === true) return this.push(Buffer.from([0xc3]));
    if (typeof value === "bigint") return this.writeInteger(value, depth);
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) {
        throw new MessagePackError(`non-integer or unsafe number ${value}`);
      }
      return this.writeInteger(BigInt(value), depth);
    }
    if (typeof value === "string") {
      const bytes = Buffer.from(value, "utf8");
      if (bytes.length <= 0x1f) this.push(Buffer.from([0xa0 | bytes.length]));
      else if (bytes.length <= 0xff) this.push(Buffer.from([0xd9, bytes.length]));
      else if (bytes.length <= 0xffff) {
        const header = Buffer.alloc(3);
        header[0] = 0xda;
        header.writeUInt16BE(bytes.length, 1);
        this.push(header);
      } else {
        const header = Buffer.alloc(5);
        header[0] = 0xdb;
        header.writeUInt32BE(bytes.length, 1);
        this.push(header);
      }
      return this.push(bytes);
    }
    if (value instanceof Uint8Array) {
      const bytes = Buffer.from(value);
      if (bytes.length <= 0xff) this.push(Buffer.from([0xc4, bytes.length]));
      else if (bytes.length <= 0xffff) {
        const header = Buffer.alloc(3);
        header[0] = 0xc5;
        header.writeUInt16BE(bytes.length, 1);
        this.push(header);
      } else {
        const header = Buffer.alloc(5);
        header[0] = 0xc6;
        header.writeUInt32BE(bytes.length, 1);
        this.push(header);
      }
      return this.push(bytes);
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY_ENTRIES) throw new MessagePackError("array exceeds entry cap");
      if (value.length <= 0x0f) this.push(Buffer.from([0x90 | value.length]));
      else if (value.length <= 0xffff) {
        const header = Buffer.alloc(3);
        header[0] = 0xdc;
        header.writeUInt16BE(value.length, 1);
        this.push(header);
      } else {
        const header = Buffer.alloc(5);
        header[0] = 0xdd;
        header.writeUInt32BE(value.length, 1);
        this.push(header);
      }
      for (const entry of value) this.write(entry, depth + 1);
      return;
    }
    if (typeof value === "object") {
      const keys = Object.keys(value).sort(compareUtf8);
      if (keys.length > MAX_MAP_ENTRIES) throw new MessagePackError("map exceeds entry cap");
      if (keys.length <= 0x0f) this.push(Buffer.from([0x80 | keys.length]));
      else if (keys.length <= 0xffff) {
        const header = Buffer.alloc(3);
        header[0] = 0xde;
        header.writeUInt16BE(keys.length, 1);
        this.push(header);
      } else {
        const header = Buffer.alloc(5);
        header[0] = 0xdf;
        header.writeUInt32BE(keys.length, 1);
        this.push(header);
      }
      for (const key of keys) {
        this.write(key, depth + 1);
        this.write(value[key], depth + 1);
      }
      return;
    }
    throw new MessagePackError(`cannot encode ${typeof value}`);
  }
  writeInteger(value) {
    if (value >= 0n) {
      if (value <= 0x7fn) this.push(Buffer.from([Number(value)]));
      else if (value <= 0xffn) this.push(Buffer.from([0xcc, Number(value)]));
      else if (value <= 0xffffn) {
        const header = Buffer.alloc(3);
        header[0] = 0xcd;
        header.writeUInt16BE(Number(value), 1);
        this.push(header);
      } else if (value <= 0xffffffffn) {
        const header = Buffer.alloc(5);
        header[0] = 0xce;
        header.writeUInt32BE(Number(value), 1);
        this.push(header);
      } else if (value <= 0xffffffffffffffffn) {
        const header = Buffer.alloc(9);
        header[0] = 0xcf;
        header.writeBigUInt64BE(value, 1);
        this.push(header);
      } else {
        throw new MessagePackError("unsigned integer exceeds uint64");
      }
      return;
    }
    if (value >= -32n) this.push(Buffer.from([Number(value) & 0xff]));
    else if (value >= -128n) {
      const header = Buffer.alloc(2);
      header[0] = 0xd0;
      header.writeInt8(Number(value), 1);
      this.push(header);
    } else if (value >= -32768n) {
      const header = Buffer.alloc(3);
      header[0] = 0xd1;
      header.writeInt16BE(Number(value), 1);
      this.push(header);
    } else if (value >= -2147483648n) {
      const header = Buffer.alloc(5);
      header[0] = 0xd2;
      header.writeInt32BE(Number(value), 1);
      this.push(header);
    } else if (value >= -9223372036854775808n) {
      const header = Buffer.alloc(9);
      header[0] = 0xd3;
      header.writeBigInt64BE(value, 1);
      this.push(header);
    } else {
      throw new MessagePackError("signed integer exceeds int64");
    }
  }
  finish() {
    return Buffer.concat(this.parts);
  }
}

function encodeCanonical(value) {
  const writer = new Writer();
  writer.write(value);
  return writer.finish();
}

function project(value) {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(project);
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, entry] of Object.entries(value)) output[key] = project(entry);
    return output;
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Registry parsing and checks                                                */
/* -------------------------------------------------------------------------- */

const REGISTRY_DIRECTIONS = {
  "M→P": ["client-to-pool"],
  "P→M": ["pool-to-client"],
  either: ["client-to-pool", "pool-to-client"],
};

const MESSAGE_REGISTRY = (() => {
  const text = readFileSync(join(SPEC_DIR, "03-messages.md"), "utf8");
  const registry = new Map();
  const pattern =
    /^\| `([a-z_]+)` \| (M→P|P→M|either) \| [^|]+ \| `([a-z0-9.-]+\.schema\.json)` \| (\d+) \|/gm;
  for (const match of text.matchAll(pattern)) {
    registry.set(match[1], {
      directions: REGISTRY_DIRECTIONS[match[2]],
      schema: match[3],
      limit: Number(match[4]),
    });
  }
  return registry;
})();

if (MESSAGE_REGISTRY.size === 0) fail("spec/03-messages.md: message registry could not be parsed");

const schemaFiles = readdirSync(SCHEMA_DIR).filter((file) => file.endsWith(".json")).sort();
const schemas = new Map();
for (const file of schemaFiles) {
  const schema = readJson(join(SCHEMA_DIR, file));
  if (schema === null) continue;
  schemas.set(file, schema);
  if (schema.$schema !== "https://json-schema.org/draft/2020-12/schema") {
    fail(`schemas/${file}: unexpected $schema`);
  }
  if (schema.$id !== `https://pool.glyphq.org/protocol/schemas/v1/${file}`) {
    fail(`schemas/${file}: $id does not match the file name`);
  }
  if (schema.type !== "object") fail(`schemas/${file}: root type must be object`);
}

const envelopeSchema = schemas.get("envelope.schema.json");
const envelopeTypes = new Set(envelopeSchema?.properties?.type?.enum ?? []);
const registryTypes = new Set(MESSAGE_REGISTRY.keys());
if (
  envelopeTypes.size !== registryTypes.size ||
  [...registryTypes].some((type) => !envelopeTypes.has(type))
) {
  fail("schemas/envelope.schema.json: type enum does not match the message registry");
}
for (const [type, entry] of MESSAGE_REGISTRY) {
  if (!schemas.has(entry.schema)) {
    fail(`spec/03-messages.md: ${type} names missing schema ${entry.schema}`);
  }
}

const fixtureFiles = readdirSync(FIXTURE_DIR)
  .filter((file) => file.endsWith(".json") && file !== "index.json")
  .sort();

const parsedFixtures = new Map();
for (const file of fixtureFiles) {
  const fixture = readJson(join(FIXTURE_DIR, file));
  if (fixture === null) continue;
  parsedFixtures.set(file, fixture);
  const stem = file.slice(0, -".json".length);
  if (fixture.fixture !== stem) fail(`fixtures/${file}: fixture name must be "${stem}"`);
  if (fixture.protocol !== "GPP/1") fail(`fixtures/${file}: protocol must be GPP/1`);
  if (typeof fixture.specVersion !== "string") fail(`fixtures/${file}: specVersion is missing`);
  if (typeof fixture.description !== "string" || fixture.description.length === 0) {
    fail(`fixtures/${file}: description is missing`);
  }
  if (!Array.isArray(fixture.covers) || fixture.covers.length === 0) {
    fail(`fixtures/${file}: covers must be a non-empty array`);
  }
  if (!Array.isArray(fixture.messages) || fixture.messages.length === 0) {
    fail(`fixtures/${file}: messages must be a non-empty array`);
    continue;
  }
  const declaresAnn = fixture.messages.some((entry) => entry?.message?.type === "job");
  if (declaresAnn && fixture.metadata?.annBytes !== ANN_BYTES) {
    fail(`fixtures/${file}: metadata.annBytes must be ${ANN_BYTES} for a job vector`);
  } else if (fixture.metadata?.annBytes !== undefined && fixture.metadata.annBytes !== ANN_BYTES) {
    fail(`fixtures/${file}: metadata.annBytes must be ${ANN_BYTES}`);
  }
  for (const [index, entry] of fixture.messages.entries()) {
    const at = `fixtures/${file}[${index}]`;
    if (entry.direction !== "client-to-pool" && entry.direction !== "pool-to-client") {
      fail(`${at}: invalid direction`);
    }
    const message = entry.message;
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      fail(`${at}: message must be an object`);
      continue;
    }
    const keys = Object.keys(message).sort().join(",");
    if (keys !== "id,payload,ts,type,v") {
      fail(`${at}: envelope must have exactly v, type, id, ts, payload`);
    }
    if (message.v !== 1) fail(`${at}: envelope v must be 1`);
    if (!ULID.test(message.id)) fail(`${at}: id must be a canonical ULID`);
    if (!Number.isInteger(message.ts) || message.ts < 0) fail(`${at}: ts must be a non-negative integer`);
    const registered = MESSAGE_REGISTRY.get(message.type);
    if (!registered) {
      fail(`${at}: unknown message type ${message.type}`);
      continue;
    }
    if (entry.payloadSchema !== registered.schema) {
      fail(`${at}: payloadSchema must be ${registered.schema}`);
    }
    if (!registered.directions.includes(entry.direction)) {
      fail(`${at}: ${message.type} may only be ${registered.directions.join(" or ")}`);
    }
    if (!envelopeSchema) continue;
    const envelopeErrors = validate(envelopeSchema, message, at);
    for (const error of envelopeErrors) fail(error);
    const payloadSchema = schemas.get(entry.payloadSchema);
    if (!payloadSchema) {
      fail(`${at}: payload schema ${entry.payloadSchema} is missing`);
      continue;
    }
    for (const error of validate(payloadSchema, message.payload, `${at}.payload`)) fail(error);
    for (const error of semanticErrors(message.type, message.payload)) {
      fail(`${at}.payload: ${error}`);
    }

    if (!entry.msgpack || typeof entry.msgpack.hex !== "string") {
      fail(`${at}: msgpack.hex is missing`);
      continue;
    }
    const hex = entry.msgpack.hex;
    if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) {
      fail(`${at}: msgpack.hex must be lowercase even-length hex`);
      continue;
    }
    const bytes = Buffer.from(hex, "hex");
    if (bytes.length !== entry.msgpack.bytes) {
      fail(`${at}: msgpack.bytes is ${entry.msgpack.bytes}, decoded length is ${bytes.length}`);
    }
    if (bytes.length > MAX_FRAME_BYTES) fail(`${at}: frame exceeds ${MAX_FRAME_BYTES} bytes`);
    if (bytes.length > registered.limit) {
      fail(`${at}: frame exceeds the ${registered.limit}-byte limit for ${message.type}`);
    }
    try {
      const decoded = decodeDocument(bytes);
      const projected = project(decoded);
      if (!same(projected, message)) {
        fail(`${at}: MessagePack hex does not decode to the fixture JSON projection`);
      }
      const reencoded = encodeCanonical(decoded);
      if (reencoded.toString("hex") !== hex) {
        fail(`${at}: msgpack.hex is not the canonical encoding`);
      }
    } catch (error) {
      fail(`${at}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const MANDATORY_FIXTURES = (() => {
  const text = readFileSync(join(SPEC_DIR, "08-conformance.md"), "utf8");
  const fixtures = new Set();
  for (const line of text.split("\n")) {
    const match = /^\| `([a-z0-9-]+\.json)` \|/.exec(line);
    if (match) fixtures.add(match[1]);
  }
  return fixtures;
})();

if (MANDATORY_FIXTURES.size === 0) {
  fail("spec/08-conformance.md: mandatory-vector table could not be parsed");
}

const index = readJson(join(FIXTURE_DIR, "index.json"));
if (index !== null) {
  if (index.protocol !== "GPP/1") fail("fixtures/index.json: protocol must be GPP/1");
  if (typeof index.specVersion !== "string") fail("fixtures/index.json: specVersion is missing");
  if (!Array.isArray(index.fixtures)) {
    fail("fixtures/index.json: fixtures must be an array");
  } else {
    const listed = new Map();
    for (const entry of index.fixtures) {
      if (typeof entry.file !== "string") {
        fail("fixtures/index.json: entry without file");
        continue;
      }
      if (listed.has(entry.file)) fail(`fixtures/index.json: duplicate entry ${entry.file}`);
      listed.set(entry.file, entry);
      if (typeof entry.mandatory !== "boolean") {
        fail(`fixtures/index.json: ${entry.file} mandatory must be boolean`);
      } else if (entry.mandatory !== MANDATORY_FIXTURES.has(entry.file)) {
        fail(
          `fixtures/index.json: ${entry.file} mandatory must be ${MANDATORY_FIXTURES.has(entry.file)} per spec/08-conformance.md`,
        );
      }
      if (!Array.isArray(entry.covers) || entry.covers.length === 0) {
        fail(`fixtures/index.json: ${entry.file} covers must be a non-empty array`);
      }
      let bytes;
      try {
        bytes = readFileSync(join(FIXTURE_DIR, entry.file));
      } catch {
        fail(`fixtures/index.json: listed file ${entry.file} is missing`);
        continue;
      }
      const fixture = parsedFixtures.get(entry.file);
      if (fixture && fixture.specVersion !== index.specVersion) {
        fail(`fixtures/${entry.file}: specVersion does not match index.json`);
      }
      if (fixture && fixture.protocol !== index.protocol) {
        fail(`fixtures/${entry.file}: protocol does not match index.json`);
      }
      if (fixture && Array.isArray(entry.covers) && Array.isArray(fixture.covers)) {
        for (const cover of entry.covers) {
          if (!fixture.covers.includes(cover)) {
            fail(`fixtures/index.json: ${entry.file} covers "${cover}" is not in the fixture`);
          }
        }
      }
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (entry.sha256 !== digest) {
        fail(
          `fixtures/index.json: sha256 for ${entry.file} is stale (expected ${digest})`,
        );
      }
    }
    for (const file of fixtureFiles) {
      if (!listed.has(file)) fail(`fixtures/index.json: ${file} is not listed`);
    }
    for (const file of listed.keys()) {
      if (!fixtureFiles.includes(file)) fail(`fixtures/index.json: ${file} is not on disk`);
    }
    for (const file of MANDATORY_FIXTURES) {
      if (!listed.has(file)) fail(`fixtures/index.json: mandatory vector ${file} is not listed`);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Negative conformance vectors, constructed in memory                        */
/* -------------------------------------------------------------------------- */

function fixtureMessage(file, index = 0) {
  const name = file.endsWith(".json") ? file : `${file}.json`;
  const entry = parsedFixtures.get(name)?.messages?.[index];
  if (!entry || !entry.message) {
    fail(`negative vectors: missing base fixture ${file}[${index}]`);
    return null;
  }
  return JSON.parse(JSON.stringify(entry.message));
}

const payloadNegatives = [];
function rejectPayload(label, schema, file, index, mutate) {
  const message = fixtureMessage(file, index);
  if (message === null) return;
  mutate(message.payload, message);
  payloadNegatives.push({ label, schema, value: message.payload });
}

const semanticNegatives = [];
function rejectSemantics(label, type, file, index, mutate) {
  const message = fixtureMessage(file, index);
  if (message === null) return;
  mutate(message.payload, message);
  semanticNegatives.push({ label, type, value: message.payload });
}

const envelopeNegatives = [];
function rejectEnvelope(label, file, mutate) {
  const message = fixtureMessage(file);
  if (message === null) return;
  mutate(message);
  envelopeNegatives.push({ label, value: message });
}

function expectSchemaAccepts(label, schema, value) {
  if (!schema) {
    fail(`negative-vector control ${label}: schema is missing`);
    return;
  }
  const found = validate(schema, value);
  if (found.length > 0) {
    fail(`negative-vector control ${label}: schema rejected a valid value (${found[0]})`);
  }
}

/* Envelope shape. */
rejectEnvelope("envelope v is 2", "handshake-hello", (message) => {
  message.v = 2;
});
rejectEnvelope("envelope type is unregistered", "handshake-hello", (message) => {
  message.type = "mystery";
});
rejectEnvelope("envelope id is not an uppercase ULID", "handshake-hello", (message) => {
  message.id = message.id.toLowerCase();
});
rejectEnvelope("envelope ts is negative", "handshake-hello", (message) => {
  message.ts = -1;
});
rejectEnvelope("envelope payload is an array", "handshake-hello", (message) => {
  message.payload = [];
});
rejectEnvelope("envelope payload is nil", "handshake-hello", (message) => {
  message.payload = null;
});
rejectEnvelope("envelope has an extra field", "handshake-hello", (message) => {
  message.extra = true;
});
rejectEnvelope("envelope is missing payload", "handshake-hello", (message) => {
  delete message.payload;
});

/* hello */
rejectPayload("hello without auth.rigToken", "hello.schema.json", "handshake-hello", 0, (payload) => {
  delete payload.auth.rigToken;
});
rejectPayload("hello with empty auth.rigToken", "hello.schema.json", "handshake-hello", 0, (payload) => {
  payload.auth.rigToken = "";
});
rejectPayload(
  "hello with unknown accountingMode",
  "hello.schema.json",
  "handshake-hello-accounting-mode",
  0,
  (payload) => {
    payload.accountingMode = "mixed";
  },
);
rejectPayload("hello with duplicate capabilities", "hello.schema.json", "handshake-hello", 0, (payload) => {
  payload.capabilities = ["gpp/resume-1", "gpp/resume-1"];
});
rejectPayload("hello with too many capabilities", "hello.schema.json", "handshake-hello", 0, (payload) => {
  payload.capabilities = Array.from({ length: 33 }, (_, index) => `gpp/cap-${index}`);
});
rejectPayload("hello with an unknown platform", "hello.schema.json", "handshake-hello", 0, (payload) => {
  payload.client.platform = "freebsd";
});
rejectPayload("hello with an unknown arch", "hello.schema.json", "handshake-hello", 0, (payload) => {
  payload.client.arch = "riscv64";
});
rejectPayload("hello with a malformed client name", "hello.schema.json", "handshake-hello", 0, (payload) => {
  payload.client.name = "Glyph TUI";
});

/* welcome */
rejectPayload("welcome heartbeat interval below the floor", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.heartbeat.intervalMs = 4_999;
});
rejectPayload("welcome maxFrameBytes other than 262144", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.limits.maxFrameBytes = 262_143;
});
rejectPayload("welcome with an empty resume token", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.resumeToken = "";
});
rejectPayload("welcome with duplicate capabilities", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.capabilities = ["gpp/stats-1", "gpp/stats-1"];
});
rejectPayload("welcome with a non-boolean resumed flag", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.resumed = "false";
});
rejectPayload("welcome with a nil resume token", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.resumeToken = null;
});
rejectSemantics("welcome granting resume without a token", "welcome", "handshake-welcome", 0, (payload) => {
  delete payload.resumeToken;
});
rejectSemantics("welcome with a token but no resume grant", "welcome", "handshake-welcome", 0, (payload) => {
  payload.capabilities = ["gpp/stats-1"];
});
rejectSemantics("welcome resumed without a resume grant", "welcome", "handshake-welcome", 0, (payload) => {
  payload.capabilities = ["gpp/stats-1"];
  payload.resumed = true;
  delete payload.resumeToken;
});
rejectPayload("welcome with a different major", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.protocolVersion = "2.0.0";
});
rejectPayload("welcome with a nonzero negotiated patch", "welcome.schema.json", "handshake-welcome", 0, (payload) => {
  payload.protocolVersion = "1.2.3";
});

/* epoch */
rejectPayload("epoch with an unknown phase", "epoch.schema.json", "epoch", 0, (payload) => {
  payload.phase = "active";
});
rejectPayload("epoch with a negative start", "epoch.schema.json", "epoch", 0, (payload) => {
  payload.startsAt = -1;
});
rejectSemantics("epoch ending at its start", "epoch", "epoch", 0, (payload) => {
  payload.endsAt = payload.startsAt;
});
rejectSemantics("epoch ending before its start", "epoch", "epoch", 0, (payload) => {
  payload.endsAt = payload.startsAt - 1;
});

/* job */
rejectPayload("job with shift above 168", "job.schema.json", "job", 0, (payload) => {
  payload.parent.shift = 169;
});
rejectPayload("job with a nil parent shift", "job.schema.json", "job", 0, (payload) => {
  payload.parent.shift = null;
});
rejectPayload("non-root job parent without shift", "job.schema.json", "job", 0, (payload) => {
  delete payload.parent.shift;
});
rejectPayload("virtual-root job parent with a nonzero shift", "job.schema.json", "job", 0, (payload) => {
  payload.parent.tick = 0;
  payload.parent.index = 4_294_967_295;
  payload.parent.shift = 4;
});
rejectPayload("job with a truncated parent ANN", "job.schema.json", "job", 0, (payload) => {
  payload.parent.ann = payload.parent.ann.slice(0, 44);
});
rejectPayload("job with a 31-byte seed", "job.schema.json", "job", 0, (payload) => {
  payload.seed = Buffer.alloc(31).toString("base64");
});
rejectPayload("job with a zero artifact size", "job.schema.json", "job", 0, (payload) => {
  payload.task.sizeBytes = 0;
});
rejectPayload("job with an extra task field", "job.schema.json", "job", 0, (payload) => {
  payload.task.signature = "unsigned";
});
rejectPayload("job artifact URL with userinfo credentials", "job.schema.json", "job", 0, (payload) => {
  payload.task.artifactUrl = "https://user:pass@artifacts.example/gpp/v1/epoch-42/task.bin";
});
rejectPayload("job with an unknown algorithm", "job.schema.json", "job", 0, (payload) => {
  payload.algorithm.id = "bpp9001";
});
rejectPayload("job with a zero pool threshold", "job.schema.json", "job", 0, (payload) => {
  payload.thresholds.pool = "0";
});
rejectSemantics("job deadline equal to issuedAt", "job", "job", 0, (payload) => {
  payload.deadline = payload.issuedAt;
});
rejectSemantics("job nonce minimum above maximum", "job", "job", 0, (payload) => {
  payload.nonce.min = "2";
  payload.nonce.max = "1";
});
rejectSemantics("job nonce maximum above uint64", "job", "job", 0, (payload) => {
  payload.nonce.max = "18446744073709551616";
});
rejectSemantics("job walk salt above uint64", "job", "job-walk", 0, (payload) => {
  payload.walk.salt = "18446744073709551616";
});
rejectSemantics("job walk arm L outside the walk law", "job", "job-walk", 0, (payload) => {
  payload.walk.arms[0][0] = 0;
});
rejectSemantics("job walk arm K above the mutation budget", "job", "job-walk", 0, (payload) => {
  payload.walk.arms[0][1] = 256;
});
rejectSemantics("job walk arm with a zero weight", "job", "job-walk", 0, (payload) => {
  payload.walk.arms[0][2] = 0;
});
rejectSemantics("job walk arm with a fractional weight", "job", "job-walk", 0, (payload) => {
  payload.walk.arms[0][2] = 0.5;
});
rejectSemantics("job walk cut without cutSteps", "job", "job-walk", 0, (payload) => {
  delete payload.walk.cutSteps;
});
rejectSemantics("job walk cutSteps without cut", "job", "job-walk", 0, (payload) => {
  delete payload.walk.cut;
});
rejectPayload("job walk cut slot above 3071", "job.schema.json", "job-walk", 0, (payload) => {
  payload.walk.cut = [1, 3072];
});
rejectPayload("job walk duplicate cut slot", "job.schema.json", "job-walk", 0, (payload) => {
  payload.walk.cut = [1, 1];
});
rejectPayload("job walk cutSteps above 1000", "job.schema.json", "job-walk", 0, (payload) => {
  payload.walk.cutSteps = 1001;
});
rejectSemantics("job walk empty arms", "job", "job-walk", 0, (payload) => {
  payload.walk.arms = [];
});
rejectPayload("job walk arm of four elements", "job.schema.json", "job-walk", 0, (payload) => {
  payload.walk.arms[0] = [1, 0, 1, 2];
});

/* share */
rejectPayload("share with a 31-byte solution", "share.schema.json", "share-verdict", 0, (payload) => {
  payload.solution = Buffer.alloc(31).toString("base64");
});
rejectPayload("share with a non-v7 shareId", "share.schema.json", "share-verdict", 0, (payload) => {
  payload.shareId = "0192f3a4-5b6c-8d8e-9f01-23456789abcd";
});
rejectPayload("share with a lowercase jobId", "share.schema.json", "share-verdict", 0, (payload) => {
  payload.jobId = payload.jobId.toLowerCase();
});
rejectPayload("share with a leading-zero nonce", "share.schema.json", "share-verdict", 0, (payload) => {
  payload.nonce = "01";
});
rejectPayload("share with an extra field", "share.schema.json", "share-verdict", 0, (payload) => {
  payload.score = "0";
});
rejectSemantics("share nonce above uint64", "share", "share-verdict", 0, (payload) => {
  payload.nonce = "18446744073709551616";
});

/* verdict */
rejectPayload("accepted verdict without score", "verdict.schema.json", "share-verdict", 1, (payload) => {
  delete payload.score;
});
rejectPayload("accepted verdict without shift", "verdict.schema.json", "share-verdict", 1, (payload) => {
  delete payload.shift;
});
rejectPayload("provider accepted verdict without credit", "verdict.schema.json", "share-verdict", 2, (payload) => {
  delete payload.credit;
});
rejectPayload("stale verdict without reasonCode", "verdict.schema.json", "stale-job", 1, (payload) => {
  delete payload.reasonCode;
});
rejectPayload("pool acceptance marked final", "verdict.schema.json", "share-verdict", 1, (payload) => {
  payload.final = true;
});
rejectPayload("pool rejection marked non-final", "verdict.schema.json", "stale-job", 1, (payload) => {
  payload.final = false;
});
rejectPayload("provider verdict marked non-final", "verdict.schema.json", "share-verdict", 2, (payload) => {
  payload.final = false;
});
rejectPayload("provisional verdict carrying credit", "verdict.schema.json", "share-verdict", 1, (payload) => {
  payload.credit = "1000";
});
rejectPayload("non-accepted verdict carrying credit", "verdict.schema.json", "stale-job", 1, (payload) => {
  payload.credit = "0";
});
rejectPayload("verdict with an unknown status", "verdict.schema.json", "share-verdict", 1, (payload) => {
  payload.status = "unknown";
});
rejectPayload("verdict with shift above 168", "verdict.schema.json", "share-verdict", 1, (payload) => {
  payload.shift = 169;
});
rejectSemantics("provider status disagreeing with the verdict", "verdict", "share-verdict", 2, (payload) => {
  payload.provider.status = "rejected";
});

/* difficulty, hashrate, credit, stats, ping, pong, error, close */
rejectPayload("difficulty with a zero pool threshold", "difficulty.schema.json", "difficulty", 0, (payload) => {
  payload.pool = "0";
});
rejectPayload("hashrate with a too-short window", "hashrate.schema.json", "hashrate", 0, (payload) => {
  payload.windowMs = 999;
});
rejectPayload("hashrate with too many devices", "hashrate.schema.json", "hashrate", 0, (payload) => {
  payload.devices = Array.from({ length: 17 }, (_, index) => ({
    id: `gpu${index}`,
    hashesPerSecond: "1",
  }));
});
rejectPayload("hashrate with an empty device id", "hashrate.schema.json", "hashrate", 0, (payload) => {
  payload.devices[0].id = "";
});
rejectSemantics("hashrate with duplicate device ids", "hashrate", "hashrate", 0, (payload) => {
  payload.devices = [
    { id: "gpu0", hashesPerSecond: "1" },
    { id: "gpu0", hashesPerSecond: "2" },
  ];
});
rejectPayload("credit with an unknown unit", "credit.schema.json", "credit", 0, (payload) => {
  payload.unit = "token";
});
rejectPayload("credit with a negative credited score", "credit.schema.json", "credit", 0, (payload) => {
  payload.creditedScore = "-1";
});
rejectPayload("stats with a negative accepted count", "stats.schema.json", "stats", 0, (payload) => {
  payload.sharesAccepted = -1;
});
rejectPayload("stats with a malformed hashrate", "stats.schema.json", "stats", 0, (payload) => {
  payload.poolHashrate = "1.";
});
rejectPayload("ping with a negative nonce", "ping.schema.json", "ping", 0, (payload) => {
  payload.nonce = -1;
});
rejectPayload("pong with a negative serverTime", "pong.schema.json", "pong", 0, (payload) => {
  payload.serverTime = -1;
});
rejectPayload("error with a lowercase code", "error.schema.json", "error", 0, (payload) => {
  payload.code = "invalid_payload";
});
rejectPayload("error with an empty message", "error.schema.json", "error", 0, (payload) => {
  payload.message = "";
});
rejectPayload("error with nested details", "error.schema.json", "error", 0, (payload) => {
  payload.details = { nested: { field: "payload.solution" } };
});
rejectPayload("error with too many detail keys", "error.schema.json", "error", 0, (payload) => {
  payload.details = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`key${index}`, "value"]),
  );
});
rejectPayload("close with an unregistered code", "close.schema.json", "close", 0, (payload) => {
  payload.code = 1002;
});
rejectPayload("close with an empty reason", "close.schema.json", "close", 0, (payload) => {
  payload.reason = "";
});

/* Cross-field constraints that JSON Schema cannot express. */
rejectSemantics("welcome heartbeat timeout below 2 x interval", "welcome", "handshake-welcome", 0, (payload) => {
  payload.heartbeat.intervalMs = 15_000;
  payload.heartbeat.timeoutMs = 29_999;
});

for (const { label, schema, value } of payloadNegatives) {
  const payloadSchema = schemas.get(schema);
  if (!payloadSchema) {
    fail(`negative vectors: ${label} names missing schema ${schema}`);
    continue;
  }
  if (validate(payloadSchema, value).length === 0) {
    fail(`negative vectors: ${schema} accepted a constructed invalid payload (${label})`);
  }
}

for (const { label, schema, value } of envelopeNegatives) {
  if (validate(envelopeSchema, value).length === 0) {
    fail(`negative vectors: envelope.schema.json accepted a constructed invalid envelope (${label})`);
  }
}

for (const { label, type, value } of semanticNegatives) {
  if (semanticErrors(type, value).length === 0) {
    fail(`negative vectors: semantic checks accepted a constructed invalid payload (${label})`);
  }
}

/* Controls: the branches that MUST stay valid. */
const rootJob = fixtureMessage("job");
if (rootJob !== null) {
  rootJob.payload.parent.tick = 0;
  rootJob.payload.parent.index = 4_294_967_295;
  delete rootJob.payload.parent.shift;
  expectSchemaAccepts(
    "legacy virtual-root parent without shift",
    schemas.get("job.schema.json"),
    rootJob.payload,
  );
  rootJob.payload.parent.shift = 0;
  expectSchemaAccepts(
    "virtual-root parent with shift 0",
    schemas.get("job.schema.json"),
    rootJob.payload,
  );
}
const nonRootJob = fixtureMessage("job");
if (nonRootJob !== null) {
  nonRootJob.payload.parent.shift = 0;
  expectSchemaAccepts(
    "non-root parent with explicit shift 0",
    schemas.get("job.schema.json"),
    nonRootJob.payload,
  );
}

/* MessagePack profile: malformed bytes are constructed, never shipped. */
function expectDecodeRejects(label, hex) {
  try {
    decodeDocument(Buffer.from(hex, "hex"));
  } catch {
    return;
  }
  fail(`negative vectors: MessagePack decoder accepted invalid bytes (${label})`);
}

const pingHex = parsedFixtures.get("ping.json")?.messages?.[0]?.msgpack?.hex;
if (typeof pingHex === "string") {
  expectDecodeRejects("trailing bytes", `${pingHex}00`);
  expectDecodeRejects("concatenated envelopes", `${pingHex}${pingHex}`);
  expectDecodeRejects("truncated document", pingHex.slice(0, -2));
} else {
  fail("negative vectors: ping fixture has no canonical bytes for codec checks");
}
expectDecodeRejects("duplicate map keys", "82a16101a16102");
expectDecodeRejects("float64 value", "81a178cb3ff8000000000000");
expectDecodeRejects("float32 value", "81a178ca3fc00000");
expectDecodeRejects("extension value", "81a178d40000");
expectDecodeRejects("non-string map key", "8101c0");
expectDecodeRejects("invalid UTF-8 map key", "81a1ffc0");
expectDecodeRejects("reserved MessagePack code", "c1");
expectDecodeRejects("map entry cap", "de0041");
expectDecodeRejects("array entry cap", "dd00001001");
expectDecodeRejects("nesting depth cap", "919191919191919191c0");

/* Receivers must accept valid non-canonical widths; canonicalization is a
 * sender property, not a decode requirement. */
const nonCanonical = "81a178cd0001";
try {
  const decoded = decodeDocument(Buffer.from(nonCanonical, "hex"));
  if (!same(decoded, { x: 1 })) {
    fail("negative vectors: non-canonical uint16 encoding decoded incorrectly");
  }
  if (encodeCanonical(decoded).toString("hex") !== "81a17801") {
    fail("negative vectors: non-canonical uint16 encoding did not canonicalize");
  }
} catch (error) {
  fail(
    `negative vectors: receiver rejected a valid non-canonical width (${
      error instanceof Error ? error.message : String(error)
    })`,
  );
}

if (errors.length > 0) {
  for (const error of errors) console.error(`error: ${error}`);
  console.error(`\n${errors.length} validation error(s)`);
  process.exitCode = 1;
} else {
  console.log(
    `ok: ${schemaFiles.length} schemas, ${fixtureFiles.length} fixtures, ` +
      `${MESSAGE_REGISTRY.size} registered message types, ` +
      `${payloadNegatives.length + envelopeNegatives.length + semanticNegatives.length} ` +
      "constructed negative vectors",
  );
}
