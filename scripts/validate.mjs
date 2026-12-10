#!/usr/bin/env node
/**
 * Dependency-free integrity check for this repository.
 *
 * Usage: node scripts/validate.mjs
 *
 * It validates:
 * - every schema and fixture parses as JSON;
 * - schema $id/$schema values and the message registry agree with the files;
 * - every fixture envelope/payload validates against its named JSON Schema;
 * - fixture index hashes and the indexed file set are exact;
 * - each msgpack.hex is the canonical MessagePack encoding of the fixture JSON
 *   projection.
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

const MESSAGE_REGISTRY = (() => {
  const text = readFileSync(join(SPEC_DIR, "03-messages.md"), "utf8");
  const registry = new Map();
  const pattern =
    /^\| `([a-z_]+)` \| [^|]+ \| [^|]+ \| `([a-z0-9.-]+\.schema\.json)` \| (\d+) \|/gm;
  for (const match of text.matchAll(pattern)) {
    registry.set(match[1], { schema: match[2], limit: Number(match[3]) });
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
    if (!envelopeSchema) continue;
    const envelopeErrors = validate(envelopeSchema, message, at);
    for (const error of envelopeErrors) fail(error);
    const payloadSchema = schemas.get(entry.payloadSchema);
    if (!payloadSchema) {
      fail(`${at}: payload schema ${entry.payloadSchema} is missing`);
      continue;
    }
    for (const error of validate(payloadSchema, message.payload, `${at}.payload`)) fail(error);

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
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`error: ${error}`);
  console.error(`\n${errors.length} validation error(s)`);
  process.exitCode = 1;
} else {
  console.log(
    `ok: ${schemaFiles.length} schemas, ${fixtureFiles.length} fixtures, ` +
      `${MESSAGE_REGISTRY.size} registered message types`,
  );
}
