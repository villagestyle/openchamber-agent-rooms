// hub/main.ts
import http from "node:http";
import https from "node:https";
import { isIP as isIP2 } from "node:net";
import path2 from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs2 } from "node:fs";
import { createHash as createHash2, createPrivateKey as createPrivateKey2, createPublicKey as createPublicKey2, randomBytes as randomBytes3, timingSafeEqual as timingSafeEqual2, X509Certificate } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

// shared/vpn.ts
import { isIP } from "node:net";
function addressBytes(value) {
  let ip = value.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    return { family: 4, bytes: Uint8Array.from(parts) };
  }
  if (isIP(ip) !== 6) return null;
  if (ip.includes(".")) {
    const colon = ip.lastIndexOf(":");
    if (colon < 0 || isIP(ip.slice(colon + 1)) !== 4) return null;
    const octets = ip.slice(colon + 1).split(".").map(Number);
    ip = `${ip.slice(0, colon)}:${(octets[0] << 8 | octets[1]).toString(16)}:${(octets[2] << 8 | octets[3]).toString(16)}`;
  }
  const [left, right, ...extra] = ip.split("::");
  if (extra.length) return null;
  const parseHalf = (half) => half ? half.split(":").map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) throw new Error("Invalid IPv6 address.");
    return Number.parseInt(part, 16);
  }) : [];
  try {
    const leftWords = parseHalf(left ?? "");
    const rightWords = parseHalf(right ?? "");
    const words = ip.includes("::") ? [...leftWords, ...Array(8 - leftWords.length - rightWords.length).fill(0), ...rightWords] : [...leftWords];
    if (words.length !== 8) return null;
    const bytes = new Uint8Array(16);
    words.forEach((word, index) => {
      bytes[index * 2] = word >> 8;
      bytes[index * 2 + 1] = word & 255;
    });
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255) {
      return { family: 4, bytes: bytes.slice(12) };
    }
    return { family: 6, bytes };
  } catch {
    return null;
  }
}
function isLoopbackAddress(address) {
  const parsed = addressBytes(address);
  if (!parsed) return address.trim().toLowerCase() === "localhost";
  if (parsed.family === 4) return parsed.bytes[0] === 127;
  return parsed.bytes.slice(0, 15).every((byte) => byte === 0) && parsed.bytes[15] === 1;
}
function hubUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.protocol === "http:" && !isLoopbackAddress(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("A public Hub URL must use HTTPS; the URL must be an origin without credentials, query, or path.");
  }
  return url;
}
function parseAddressRanges(value) {
  const ranges = [];
  for (const raw of value.split(",").map((item) => item.trim()).filter(Boolean)) {
    const [address, prefixText, ...extra] = raw.split("/");
    if (extra.length || !address) throw new Error(`Invalid HUB_ALLOWED_CIDRS entry: ${raw}`);
    const parsed = addressBytes(address);
    if (!parsed) throw new Error(`Invalid HUB_ALLOWED_CIDRS address: ${raw}`);
    const originalAddress = address.trim().replace(/^\[|\]$/g, "").toLowerCase();
    const mappedIpv4 = isIP(originalAddress) === 6 && parsed.family === 4;
    if (prefixText !== void 0 && !/^\d+$/.test(prefixText)) {
      throw new Error(`Invalid HUB_ALLOWED_CIDRS prefix: ${raw}`);
    }
    const inputPrefix = prefixText === void 0 ? mappedIpv4 ? 128 : parsed.family === 4 ? 32 : 128 : Number(prefixText);
    if (mappedIpv4 && prefixText !== void 0 && inputPrefix < 96) {
      throw new Error(`Invalid HUB_ALLOWED_CIDRS prefix for an IPv4-mapped IPv6 address: ${raw}`);
    }
    const prefix = mappedIpv4 ? inputPrefix - 96 : inputPrefix;
    const max = parsed.family === 4 ? 32 : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw new Error(`Invalid HUB_ALLOWED_CIDRS prefix: ${raw}`);
    }
    ranges.push({ family: parsed.family, bytes: parsed.bytes, prefix });
    if (ranges.length > 256) throw new Error("HUB_ALLOWED_CIDRS may contain at most 256 ranges.");
  }
  return ranges;
}
function allowsEntireAddressFamily(ranges, family) {
  const matching = ranges.filter((range) => range.family === family);
  if (!matching.length) return false;
  const bits = family === 4 ? 32n : 128n;
  const max = (1n << bits) - 1n;
  const intervals = matching.map((range) => {
    const value = range.bytes.reduce((result, byte) => result << 8n | BigInt(byte), 0n);
    const hostBits = bits - BigInt(range.prefix);
    const start = value >> hostBits << hostBits;
    return { start, end: start + (1n << hostBits) - 1n };
  }).sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
  if (intervals[0].start !== 0n) return false;
  let end = intervals[0].end;
  for (const interval of intervals.slice(1)) {
    if (interval.start > end + 1n) return false;
    if (interval.end > end) end = interval.end;
  }
  return end === max;
}
function addressAllowed(address, ranges) {
  const parsed = addressBytes(address);
  if (!parsed) return false;
  return ranges.some((range) => {
    if (range.family !== parsed.family) return false;
    const fullBytes = Math.floor(range.prefix / 8);
    const remaining = range.prefix % 8;
    for (let index = 0; index < fullBytes; index += 1) {
      if (parsed.bytes[index] !== range.bytes[index]) return false;
    }
    if (remaining === 0) return true;
    const mask = 255 << 8 - remaining & 255;
    return (parsed.bytes[fullBytes] & mask) === (range.bytes[fullBytes] & mask);
  });
}

// hub/security.ts
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
var COOKIE = "agent_rooms_session";
var SESSION_MS = 12 * 60 * 60 * 1e3;
var digest = (value) => createHash("sha256").update(value).digest();
var equal = (a, b) => timingSafeEqual(digest(a), digest(b));
function createBrowserAuth(adminToken2, origin2) {
  const sessions = /* @__PURE__ */ new Map();
  const attempts = /* @__PURE__ */ new Map();
  const cookie = (value, age) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${origin2.startsWith("https:") ? "; Secure" : ""}`;
  const sessionId = (req) => {
    const match = (req.headers.cookie ?? "").split(";").map((item) => item.trim()).find((item) => item.startsWith(COOKIE + "="));
    return match?.slice(COOKIE.length + 1) ?? "";
  };
  const read = (req) => {
    const id = sessionId(req);
    const entry = sessions.get(digest(id).toString("hex"));
    return entry && entry.expires > Date.now() ? entry : null;
  };
  const csrfAllowed = (req) => {
    const entry = read(req);
    return Boolean(entry && req.headers.origin === origin2 && typeof req.headers["x-hub-csrf"] === "string" && equal(req.headers["x-hub-csrf"], entry.csrf));
  };
  return {
    read,
    csrfAllowed,
    authenticate(req) {
      const authorization = req.headers.authorization ?? "";
      if (authorization.startsWith("Bearer ")) return equal(authorization.slice(7), adminToken2);
      return Boolean(read(req)) && (["GET", "HEAD"].includes(req.method ?? "") || csrfAllowed(req));
    },
    login(req, res, value) {
      if (req.headers.origin !== origin2) return { status: 403, body: { error: "Same-origin login is required." } };
      const now = Date.now();
      for (const [key2, entry] of attempts) if (entry.until <= now) attempts.delete(key2);
      for (const [key2, entry] of sessions) if (entry.expires <= now) sessions.delete(key2);
      const key = req.socket.remoteAddress ?? "unknown";
      const rate = attempts.get(key) ?? { count: 0, until: now + 15 * 6e4 };
      if (rate.count >= 10 || attempts.size > 4096) return { status: 429, body: { error: "Too many login attempts. Try again later." } };
      if (typeof value !== "string" || !equal(value, adminToken2)) {
        rate.count += 1;
        attempts.set(key, rate);
        return { status: 401, body: { error: "Invalid admin credential." } };
      }
      attempts.delete(key);
      if (sessions.size >= 100) return { status: 429, body: { error: "Too many active sessions." } };
      sessions.delete(digest(sessionId(req)).toString("hex"));
      const id = randomBytes(32).toString("base64url");
      const csrf = randomBytes(32).toString("base64url");
      sessions.set(digest(id).toString("hex"), { csrf, expires: now + SESSION_MS });
      res.setHeader("Set-Cookie", cookie(id, SESSION_MS / 1e3));
      return { status: 200, body: { csrf, expiresAt: now + SESSION_MS } };
    },
    logout(req, res) {
      sessions.delete(digest(sessionId(req)).toString("hex"));
      res.setHeader("Set-Cookie", cookie("", 0));
    }
  };
}

// shared/session-id-text.js
var containsSessionIdText = (value) => /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/.test(value);
var redactSessionIdText = (value) => value.replace(/(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/g, "$1[SESSION_ID]");
var SEMANTIC_FIELDS = /* @__PURE__ */ new Set([
  "id",
  "roomId",
  "docId",
  "ticketId",
  "approvalId",
  "eventId",
  "remoteCommandId",
  "commandId",
  "decisionId",
  "questionId",
  "lastId"
]);
function redactIdentifier(value) {
  return value.replace(/(^|[^A-Za-z0-9_])ses_([A-Za-z0-9]+)(?![A-Za-z0-9_])/g, "$1private_$2");
}
function externalSessionPayload(value, field = "", path3 = "") {
  if (typeof value === "string") return SEMANTIC_FIELDS.has(field) ? redactIdentifier(value) : redactSessionIdText(value);
  if (Array.isArray(value)) return value.map((entry) => externalSessionPayload(entry, field, `${path3}[]`));
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (containsSessionIdText(key)) continue;
    if (/sessionid/i.test(key)) {
      if (key === "sessionId" && child === null && /(?:^|\.)(?:approval|approvals\[\])\.assignee$/.test(path3)) result[key] = null;
      continue;
    }
    result[key] = externalSessionPayload(child, key, path3 ? `${path3}.${key}` : key);
  }
  return result;
}

// shared/hub-capability.js
var HUB_CAPABILITY_INQUIRY_GROUP = "inquiry-group";
var HUB_CAPABILITY_TICKET_DUE = "ticket-due";
var HUB_CAPABILITIES = [HUB_CAPABILITY_INQUIRY_GROUP, HUB_CAPABILITY_TICKET_DUE];

// shared/approval-protocol.ts
var APPROVAL_ID_RE = /^a_[a-f0-9]{12}$/;
var MAX_APPROVAL_TITLE = 200;
var MAX_APPROVAL_BODY = 4e3;
var MAX_APPROVAL_MESSAGE = 2e3;
var MAX_APPROVAL_OPTIONS = 6;
var MAX_APPROVAL_OPTION_VALUE = 80;
var MAX_APPROVAL_OPTION_LABEL = 120;
var MAX_APPROVAL_EVENTS = 200;
var INQUIRY_GROUP_KIND = "inquiry-group";
var MAX_INQUIRY_QUESTIONS = 12;
var INQUIRY_QUESTION_ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
var MAX_INQUIRY_QUESTION_PROMPT = 400;
var MAX_INQUIRY_QUESTION_OPTIONS = MAX_APPROVAL_OPTIONS;
var MAX_INQUIRY_ANSWER_TEXT = 500;
var INQUIRY_QUESTION_KINDS = ["choice", "text", "boolean"];
var INQUIRY_ANSWER_STATES = ["value", "na", "skipped"];
var isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
var isBoundedString = (value, min, max) => typeof value === "string" && value.length >= min && value.length <= max;
function isApprovalKind(value) {
  return value === "approval" || value === "inquiry" || value === INQUIRY_GROUP_KIND;
}
function isApprovalStatus(value) {
  return value === "pending" || value === "approved" || value === "denied" || value === "answered" || value === "expired" || value === "cancelled";
}
function isApprovalEventKind(value) {
  return value === "created" || value === "decided" || value === "expired" || value === "cancelled";
}
function isApprovalOption(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const option = value;
  return isBoundedString(option.value, 1, MAX_APPROVAL_OPTION_VALUE) && isBoundedString(option.label, 1, MAX_APPROVAL_OPTION_LABEL);
}
var hasOnlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));
function isInquiryQuestionOption(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const option = value;
  if (!hasOnlyKeys(option, ["value", "label"])) return false;
  if (!isBoundedString(option.value, 1, MAX_APPROVAL_OPTION_VALUE) || option.value !== option.value.trim()) return false;
  if (!isBoundedString(option.label, 1, MAX_APPROVAL_OPTION_LABEL) || option.label !== option.label.trim()) return false;
  return true;
}
function isInquiryQuestion(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const question = value;
  if (!hasOnlyKeys(question, ["id", "prompt", "kind", "required", "allowNA", "options"])) return false;
  if (typeof question.id !== "string" || !INQUIRY_QUESTION_ID_RE.test(question.id)) return false;
  if (!isBoundedString(question.prompt, 1, MAX_INQUIRY_QUESTION_PROMPT)) return false;
  if (!question.prompt.trim()) return false;
  if (!INQUIRY_QUESTION_KINDS.includes(question.kind)) return false;
  if (typeof question.required !== "boolean" || typeof question.allowNA !== "boolean") return false;
  if (!Array.isArray(question.options) || question.options.length > MAX_INQUIRY_QUESTION_OPTIONS) return false;
  if (!question.options.every(isInquiryQuestionOption)) return false;
  const optionValues = question.options.map((option) => option.value);
  if (new Set(optionValues).size !== optionValues.length) return false;
  if (question.kind === "choice") return question.options.length >= 1;
  return question.options.length === 0;
}
function isInquiryQuestions(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_INQUIRY_QUESTIONS) return false;
  if (!value.every(isInquiryQuestion)) return false;
  const ids = value.map((question) => question.id);
  return new Set(ids).size === ids.length;
}
function isInquiryAnswerShape(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const answer = value;
  if (!hasOnlyKeys(answer, ["questionId", "state", "value"])) return false;
  if (typeof answer.questionId !== "string" || !INQUIRY_QUESTION_ID_RE.test(answer.questionId)) return false;
  if (!INQUIRY_ANSWER_STATES.includes(answer.state)) return false;
  if (answer.value !== void 0) {
    if (answer.state !== "value") return false;
    if (typeof answer.value !== "string" && typeof answer.value !== "boolean") return false;
  }
  return true;
}
function collectInquiryAnswerErrors(questions, answers) {
  const errors = [];
  if (!Array.isArray(answers)) {
    return [{ questionId: "", code: "invalid_type", message: "answers must be an array." }];
  }
  const byId = new Map(questions.map((question) => [question.id, question]));
  const seen = /* @__PURE__ */ new Set();
  const answered = /* @__PURE__ */ new Set();
  for (const entry of answers) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push({ questionId: "", code: "invalid_type", message: "Each answer must be an object." });
      continue;
    }
    const raw = entry;
    const questionId = typeof raw.questionId === "string" ? raw.questionId : "";
    if (!hasOnlyKeys(raw, ["questionId", "state", "value"])) {
      errors.push({ questionId, code: "unexpected_field", message: `Question ${questionId || "(missing id)"} has an unexpected field.` });
      continue;
    }
    const question = byId.get(questionId);
    if (!question) {
      errors.push({ questionId, code: "unknown_question", message: `Unknown question id "${questionId}".` });
      continue;
    }
    if (seen.has(questionId)) {
      errors.push({ questionId, code: "duplicate_answer", message: `Question "${questionId}" was answered more than once.` });
      continue;
    }
    seen.add(questionId);
    const state = raw.state;
    if (!INQUIRY_ANSWER_STATES.includes(state)) {
      errors.push({ questionId, code: "invalid_state", message: `Question "${questionId}" needs state value, na or skipped.` });
      continue;
    }
    if (state === "na") {
      if (raw.value !== void 0) {
        errors.push({ questionId, code: "unexpected_field", message: `Question "${questionId}" must not carry a value when not applicable.` });
        continue;
      }
      if (!question.allowNA) {
        errors.push({ questionId, code: "na_not_allowed", message: `Question "${questionId}" does not allow N/A.` });
        continue;
      }
      answered.add(questionId);
      continue;
    }
    if (state === "skipped") {
      if (raw.value !== void 0) {
        errors.push({ questionId, code: "unexpected_field", message: `Question "${questionId}" must not carry a value when skipped.` });
        continue;
      }
      if (question.required) {
        errors.push({ questionId, code: "required_cannot_be_skipped", message: `Question "${questionId}" is required and cannot be skipped.` });
        continue;
      }
      answered.add(questionId);
      continue;
    }
    if (raw.value === void 0) {
      errors.push({ questionId, code: "missing_value", message: `Question "${questionId}" needs a value.` });
      continue;
    }
    if (question.kind === "boolean") {
      if (typeof raw.value !== "boolean") {
        errors.push({ questionId, code: "invalid_value", message: `Question "${questionId}" expects true or false.` });
        continue;
      }
    } else if (question.kind === "choice") {
      if (typeof raw.value !== "string" || !question.options.some((option) => option.value === raw.value)) {
        errors.push({ questionId, code: "invalid_option", message: `Question "${questionId}" expects one of its listed options.` });
        continue;
      }
    } else {
      if (typeof raw.value !== "string" || !raw.value.trim()) {
        errors.push({ questionId, code: "invalid_value", message: `Question "${questionId}" expects a text answer.` });
        continue;
      }
      if (raw.value.length > MAX_INQUIRY_ANSWER_TEXT) {
        errors.push({ questionId, code: "too_long", message: `Question "${questionId}" is limited to ${MAX_INQUIRY_ANSWER_TEXT} characters.` });
        continue;
      }
    }
    answered.add(questionId);
  }
  for (const question of questions) {
    if (answered.has(question.id)) continue;
    if (!question.required) continue;
    errors.push({
      questionId: question.id,
      code: "missing_answer",
      message: `Question "${question.id}" is required and needs an answer.`
    });
  }
  return errors;
}
function isValidInquiryAnswers(questions, answers) {
  return Array.isArray(answers) && answers.length <= questions.length && answers.every(isInquiryAnswerShape) && collectInquiryAnswerErrors(questions, answers).length === 0;
}
function isStoredInquiryAnswers(questions, answers) {
  return isValidInquiryAnswers(questions, answers) && answers.length === questions.length;
}
function normalizeInquiryAnswers(questions, value) {
  if (!isValidInquiryAnswers(questions, value)) return null;
  const byId = new Map(value.map((answer) => [answer.questionId, answer]));
  return questions.map((question) => {
    const answer = byId.get(question.id);
    if (!answer) return { questionId: question.id, state: "skipped" };
    if (answer.state !== "value") return { questionId: question.id, state: answer.state };
    if (typeof answer.value === "string") {
      return { questionId: question.id, state: "value", value: answer.value.trim() };
    }
    return { questionId: question.id, state: "value", value: Boolean(answer.value) };
  });
}
function isApprovalDecision(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = value;
  const by = decision.by;
  if (!by || typeof by !== "object" || Array.isArray(by)) return false;
  const author = by;
  if (author.kind !== "user" && author.kind !== "remote-admin") return false;
  if (author.handle !== "you") return false;
  if (!isFiniteNumber(decision.at)) return false;
  if (!isBoundedString(decision.value, 1, MAX_APPROVAL_MESSAGE)) return false;
  if (decision.answers !== void 0 && (!Array.isArray(decision.answers) || decision.answers.length < 1 || decision.answers.length > MAX_INQUIRY_QUESTIONS)) return false;
  if (Array.isArray(decision.answers) && !decision.answers.every(isInquiryAnswerShape)) return false;
  if (decision.message !== void 0 && !isBoundedString(decision.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (decision.source !== "panel" && decision.source !== "hub") return false;
  if (decision.ip !== void 0 && !isBoundedString(decision.ip, 1, 120)) return false;
  if (decision.commandId !== void 0 && !isBoundedString(decision.commandId, 1, 80)) return false;
  if (!isBoundedString(decision.decisionId, 1, 120)) return false;
  if (decision.expectedVersion !== void 0 && (!isFiniteNumber(decision.expectedVersion) || !Number.isInteger(decision.expectedVersion) || decision.expectedVersion < 1)) return false;
  return true;
}
function isApprovalEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value;
  if (!isFiniteNumber(event.ts) || !isApprovalEventKind(event.kind)) return false;
  if (!isBoundedString(event.by, 1, 80)) return false;
  if (event.text !== void 0 && !isBoundedString(event.text, 0, MAX_APPROVAL_MESSAGE)) return false;
  return true;
}
function isApprovalView(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const approval = value;
  if (typeof approval.id !== "string" || !APPROVAL_ID_RE.test(approval.id)) return false;
  if (!isBoundedString(approval.roomId, 1, 64)) return false;
  if (!isApprovalKind(approval.kind) || !isApprovalStatus(approval.status)) return false;
  if (!isBoundedString(approval.title, 1, MAX_APPROVAL_TITLE)) return false;
  if (typeof approval.body !== "string" || approval.body.length > MAX_APPROVAL_BODY) return false;
  if (!Array.isArray(approval.options) || approval.options.length > MAX_APPROVAL_OPTIONS) return false;
  if (!approval.options.every(isApprovalOption)) return false;
  const optionValues = approval.options.map((option) => option.value);
  if (new Set(optionValues).size !== optionValues.length) return false;
  const isGroup = approval.kind === INQUIRY_GROUP_KIND;
  if (isGroup) {
    if (!isInquiryQuestions(approval.questions)) return false;
    if (approval.options.length !== 0) return false;
  } else if (approval.questions !== void 0) {
    return false;
  }
  const questions = isGroup ? approval.questions : [];
  if (approval.answers !== void 0) {
    if (!isGroup || !isStoredInquiryAnswers(questions, approval.answers)) return false;
    if (approval.status === "pending") return false;
  }
  if (isGroup && approval.status === "answered" && approval.answers === void 0) return false;
  const requestedBy = approval.requestedBy;
  if (!requestedBy || typeof requestedBy !== "object" || Array.isArray(requestedBy)) return false;
  const requester = requestedBy;
  if (!isBoundedString(requester.handle, 1, 32)) return false;
  if (requester.sessionId !== void 0 && !isBoundedString(requester.sessionId, 1, 120)) return false;
  const assignee = approval.assignee;
  if (!assignee || typeof assignee !== "object" || Array.isArray(assignee)) return false;
  const target = assignee;
  if (target.sessionId !== null) return false;
  if (!isBoundedString(target.handle, 1, 32)) return false;
  if (!isFiniteNumber(approval.expiresAt) || !isFiniteNumber(approval.createdAt) || !isFiniteNumber(approval.updatedAt)) return false;
  if (!isFiniteNumber(approval.version) || approval.version < 1 || !Number.isInteger(approval.version)) return false;
  if (!Array.isArray(approval.events) || approval.events.length > MAX_APPROVAL_EVENTS) return false;
  if (!approval.events.every(isApprovalEvent)) return false;
  if (approval.decision !== void 0 && approval.decision !== null && !isApprovalDecision(approval.decision)) return false;
  if (["approved", "denied", "answered"].includes(approval.status) && !approval.decision) return false;
  if (approval.decision) {
    if (isGroup) {
      if (!isStoredInquiryAnswers(questions, approval.decision.answers)) return false;
    } else if (approval.decision.answers !== void 0) {
      return false;
    }
  }
  return true;
}
function isApprovalDecidePayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value;
  if (typeof payload.approvalId !== "string" || !APPROVAL_ID_RE.test(payload.approvalId)) return false;
  const hasAnswers = payload.answers !== void 0;
  if (!isBoundedString(payload.value, hasAnswers ? 0 : 1, MAX_APPROVAL_MESSAGE)) return false;
  if (hasAnswers) {
    if (!Array.isArray(payload.answers) || payload.answers.length > MAX_INQUIRY_QUESTIONS) return false;
    if (!payload.answers.every(isInquiryAnswerShape)) return false;
  }
  if (payload.message !== void 0 && !isBoundedString(payload.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (!isBoundedString(payload.decisionId, 1, 120)) return false;
  if (payload.expectedVersion !== void 0 && (!isFiniteNumber(payload.expectedVersion) || !Number.isInteger(payload.expectedVersion) || payload.expectedVersion < 1)) return false;
  if (payload.sourceIp !== void 0 && !isBoundedString(payload.sourceIp, 1, 120)) return false;
  return true;
}

// hub/web-push.ts
import { execFileSync } from "node:child_process";
import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes as randomBytes2,
  sign
} from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
var PUSH_TTL_SECONDS = 60 * 60;
var PUSH_TIMEOUT_MS = 1e4;
var MAX_PUSH_BODY = 3e3;
var b64u = (value) => value.toString("base64url");
var unb64u = (value) => Buffer.from(value, "base64url");
function hkdfExpand(prk, info, length) {
  const infoBytes = Buffer.isBuffer(info) ? info : Buffer.from(info, "utf8");
  const chunks = [];
  let previous = Buffer.alloc(0);
  let counter = 1;
  let total = 0;
  while (total < length) {
    previous = createHmac("sha256", prk).update(Buffer.concat([previous, infoBytes, Buffer.from([counter])])).digest();
    chunks.push(previous);
    total += previous.length;
    counter += 1;
  }
  return Buffer.concat(chunks).subarray(0, length);
}
function isLoopbackHostname(hostname) {
  const value = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "::1" || value.endsWith(".localhost");
}
function publicKeyFromJwk(jwk) {
  const x = typeof jwk.x === "string" ? unb64u(jwk.x) : Buffer.alloc(0);
  const y = typeof jwk.y === "string" ? unb64u(jwk.y) : Buffer.alloc(0);
  if (x.length !== 32 || y.length !== 32) throw new Error("The VAPID key is not a P-256 key.");
  return b64u(Buffer.concat([Buffer.from([4]), x, y]));
}
async function restrictVapidFile(file) {
  await fs.chmod(file, 384).catch(() => void 0);
  if (process.platform !== "win32") return;
  const user = process.env.USERNAME;
  if (!user) return;
  try {
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], { stdio: "ignore", windowsHide: true });
  } catch {
  }
}
async function loadOrCreateVapidKeys(dataDir2, subject) {
  const file = path.join(dataDir2, "push-vapid.json");
  let existing = null;
  try {
    existing = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    let parsed;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new Error("push-vapid.json is not valid JSON. Restore the file or remove it to rotate the key.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("push-vapid.json is invalid. Restore the file or remove it to rotate the key.");
    }
    const record2 = parsed;
    const jwk = record2.privateKeyJwk;
    if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) || typeof jwk.d !== "string") {
      throw new Error("push-vapid.json has no private key. Restore the file or remove it to rotate the key.");
    }
    const privateKeyJwk2 = jwk;
    createPrivateKey({ key: privateKeyJwk2, format: "jwk" });
    return {
      privateKeyJwk: privateKeyJwk2,
      publicKey: publicKeyFromJwk(privateKeyJwk2),
      subject,
      createdAt: typeof record2.createdAt === "number" ? record2.createdAt : Date.now()
    };
  }
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privateKeyJwk = pair.privateKey.export({ format: "jwk" });
  const publicKey = publicKeyFromJwk(privateKeyJwk);
  const record = { privateKeyJwk, publicKey, subject, createdAt: Date.now() };
  try {
    await fs.writeFile(file, JSON.stringify(record, null, 2) + "\n", { mode: 384, flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") return loadOrCreateVapidKeys(dataDir2, subject);
    throw error;
  }
  await restrictVapidFile(file);
  return record;
}
function vapidAuthorization(keys, endpoint) {
  const audience = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1e3) + 12 * 60 * 60,
    sub: keys.subject
  })));
  const unsigned = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: createPrivateKey({ key: keys.privateKeyJwk, format: "jwk" }),
    dsaEncoding: "ieee-p1363"
  });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${keys.publicKey}`;
}
function encryptPushBody(payload, p256dh, auth) {
  if (payload.length > MAX_PUSH_BODY) throw new Error("The push payload is too large.");
  const userAgentPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (userAgentPublic.length !== 65 || userAgentPublic[0] !== 4) throw new Error("The subscription p256dh key is invalid.");
  if (authSecret.length !== 16) throw new Error("The subscription auth secret is invalid.");
  const ephemeral = createECDH("prime256v1");
  const applicationServerPublic = ephemeral.generateKeys();
  const sharedSecret = ephemeral.computeSecret(userAgentPublic);
  const authInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    userAgentPublic,
    applicationServerPublic
  ]);
  const prkKey = createHmac("sha256", authSecret).update(sharedSecret).digest();
  const ikm = hkdfExpand(prkKey, authInfo, 32);
  const salt = randomBytes2(16);
  const prk = createHmac("sha256", salt).update(ikm).digest();
  const cek = hkdfExpand(prk, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdfExpand(prk, "Content-Encoding: nonce\0", 12);
  const record = Buffer.concat([payload, Buffer.from([2])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096, 0);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([applicationServerPublic.length]),
    applicationServerPublic,
    ciphertext
  ]);
}
function normalizePushSubscription(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A push subscription is invalid.");
  const input = value;
  if (typeof input.endpoint !== "string" || input.endpoint.length < 12 || input.endpoint.length > 2048) {
    throw new Error("The push endpoint is invalid.");
  }
  let endpoint;
  try {
    endpoint = new URL(input.endpoint);
  } catch {
    throw new Error("The push endpoint is invalid.");
  }
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopbackHostname(endpoint.hostname))) {
    throw new Error("Push endpoints must use HTTPS (HTTP is allowed only for a loopback test endpoint).");
  }
  const keys = input.keys;
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) throw new Error("The push subscription keys are invalid.");
  const keyRecord = keys;
  if (typeof keyRecord.p256dh !== "string" || typeof keyRecord.auth !== "string") {
    throw new Error("The push subscription keys are invalid.");
  }
  const p256dh = unb64u(keyRecord.p256dh);
  const auth = unb64u(keyRecord.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4) throw new Error("The push p256dh key is invalid.");
  if (auth.length !== 16) throw new Error("The push auth secret is invalid.");
  const expirationTime = input.expirationTime;
  if (expirationTime !== void 0 && expirationTime !== null && (typeof expirationTime !== "number" || !Number.isFinite(expirationTime))) {
    throw new Error("The push expiration time is invalid.");
  }
  return {
    endpoint: endpoint.toString(),
    p256dh: keyRecord.p256dh,
    auth: keyRecord.auth,
    expirationTime: typeof expirationTime === "number" ? expirationTime : null
  };
}
async function sendWebPush(subscription, payload, keys) {
  let body;
  try {
    body = encryptPushBody(Buffer.from(JSON.stringify(payload), "utf8"), subscription.p256dh, subscription.auth);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const response = await fetch(subscription.endpoint, {
      method: "POST",
      headers: {
        authorization: vapidAuthorization(keys, subscription.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
        ttl: String(PUSH_TTL_SECONDS),
        urgency: "high"
      },
      body,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS)
    });
    const text = await response.text().catch(() => "");
    return {
      ok: response.ok,
      status: response.status,
      ...response.ok ? {} : { error: text.slice(0, 300) || `Push service answered ${response.status}.` }
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// shared/leader-status.ts
var LEADER_STATUS_TEXT_MAX = 120;

// shared/remote-protocol.ts
var REMOTE_PROTOCOL_VERSION = 1;
var MAX_SYNC_EVENTS_PER_BATCH = 200;
var MAX_COMMANDS_PER_POLL = 10;
var NODE_OFFLINE_AFTER_MS = 6e4;
var COMMAND_TTL_MS = 30 * 1e3;
var REGISTRATION_TTL_MS = 15 * 60 * 1e3;
var MAX_MESSAGE_TEXT = 6e3;
var MAX_TICKET_TITLE = 160;
var MAX_TICKET_DESCRIPTION = 2e4;
var MAX_TICKET_COMMENT = 2e3;
var MIN_TICKET_DUE_AT = 9466848e5;
var MAX_TICKET_DUE_AT = 41024448e5;
var HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function isHandle(value) {
  return typeof value === "string" && HANDLE_RE.test(value);
}
function isRuntimeStatus(value) {
  return value === "idle" || value === "busy" || value === "waiting" || value === "unknown";
}
function isRoomNotify(value) {
  return value === "mentions" || value === "all";
}
function isTicketStatus(value) {
  return value === "open" || value === "doing" || value === "blocked" || value === "done" || value === "cancelled";
}
function isTicketPriority(value) {
  return value === "low" || value === "normal" || value === "high" || value === "urgent";
}
function isDocFormat(value) {
  return value === "markdown" || value === "text";
}
function isTicketDueAt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_TICKET_DUE_AT && value <= MAX_TICKET_DUE_AT;
}
function isOptionalNullableTicketDueAt(value) {
  return value === void 0 || value === null || isTicketDueAt(value);
}
function isStringArray(value, maxItem = 200) {
  return Array.isArray(value) && value.length <= 50 && value.every((item) => typeof item === "string" && item.length <= maxItem);
}
function optionalStringArray(value) {
  return value === void 0 || isStringArray(value);
}
function isMessagePostPayload(value) {
  if (!isRecord(value)) return false;
  if (typeof value.text !== "string" || !value.text.trim() || value.text.length > MAX_MESSAGE_TEXT) return false;
  if (!optionalStringArray(value.mentions)) return false;
  if (!optionalStringArray(value.docs)) return false;
  return true;
}
function isTicketCreatePayload(value) {
  if (!isRecord(value)) return false;
  if (typeof value.title !== "string" || !value.title.trim() || value.title.length > MAX_TICKET_TITLE) return false;
  if (value.description !== void 0 && (typeof value.description !== "string" || value.description.length > MAX_TICKET_DESCRIPTION)) return false;
  if (value.priority !== void 0 && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== void 0 && value.assignee !== null && (typeof value.assignee !== "string" || !value.assignee)) return false;
  if (!isOptionalNullableTicketDueAt(value.dueAt)) return false;
  return true;
}
function isTicketUpdatePayload(value) {
  if (!isRecord(value)) return false;
  if (typeof value.ticketId !== "string" || !value.ticketId) return false;
  if (value.status !== void 0 && !isTicketStatus(value.status)) return false;
  if (value.priority !== void 0 && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== void 0 && value.assignee !== null && (typeof value.assignee !== "string" || !value.assignee)) return false;
  if (value.comment !== void 0 && (typeof value.comment !== "string" || value.comment.length > MAX_TICKET_COMMENT)) return false;
  if (!isOptionalNullableTicketDueAt(value.dueAt)) return false;
  if (value.expectedUpdatedAt !== void 0 && (typeof value.expectedUpdatedAt !== "number" || !Number.isFinite(value.expectedUpdatedAt))) return false;
  return value.status !== void 0 || value.priority !== void 0 || value.assignee !== void 0 || value.comment !== void 0 || value.dueAt !== void 0;
}
function isCommandInput(value) {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "message.post") return isMessagePostPayload(value.payload);
  if (value.type === "ticket.create") return isTicketCreatePayload(value.payload);
  if (value.type === "ticket.update") return isTicketUpdatePayload(value.payload);
  if (value.type === "approval.decide") return isApprovalDecidePayload(value.payload);
  return false;
}
function isAuthorView(value) {
  if (!isRecord(value)) return false;
  if (value.kind !== "agent" && value.kind !== "user" && value.kind !== "system") return false;
  return typeof value.handle === "string" && value.handle.length > 0 && value.handle.length <= 32;
}
function isQuotaLevel(value) {
  return value === "ok" || value === "warn" || value === "full" || value === "host-limit";
}
function isRoomQuotaQueueReason(value) {
  return value === "host-limit" || value === "room-budget" || value === "pool-budget" || value === "recipient-limit" || value === "send-failed";
}
function isOptionalQueueReason(value) {
  return value === void 0 || value === null || isRoomQuotaQueueReason(value);
}
function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function isNullableFinite(value) {
  return value === null || typeof value === "number" && Number.isFinite(value);
}
function isQuotaPool(value) {
  return isRecord(value) && isFiniteNonNegative(value.used) && isFiniteNonNegative(value.limit) && Object.keys(value).every((key) => key === "used" || key === "limit");
}
function isRoomQuotaSummary(value) {
  if (!isRecord(value)) return false;
  if (!isFiniteNonNegative(value.asOf) || !isFiniteNonNegative(value.warnPercent)) return false;
  if (!isQuotaLevel(value.level) || !isQuotaLevel(value.overallLevel)) return false;
  const host2 = value.hostPrompt;
  if (!isRecord(host2) || !isFiniteNonNegative(host2.used) || !isFiniteNonNegative(host2.limit) || !isFiniteNonNegative(host2.windowMs) || !isNullableFinite(host2.nextAt) || !isNullableFinite(host2.resetAt) || typeof host2.limited !== "boolean") return false;
  const pools = value.pools;
  if (!isRecord(pools) || !isQuotaPool(pools.agent) || !isQuotaPool(pools.human) || !isQuotaPool(pools.force) || !isQuotaPool(pools.total)) return false;
  const room = value.room;
  if (!isRecord(room) || !isQuotaPool(room.agent) || !isRecord(room.queued) || !isFiniteNonNegative(room.queued.mentions) || !isNullableFinite(room.queued.nextAt) || typeof room.queued.hostLimited !== "boolean" || !isOptionalQueueReason(room.queued.reason)) return false;
  const queued = value.queued;
  if (!isRecord(queued) || !isFiniteNonNegative(queued.mentions) || !isNullableFinite(queued.nextAt) || typeof queued.hostLimited !== "boolean" || !isOptionalQueueReason(queued.reason)) return false;
  const allowedTop = /* @__PURE__ */ new Set(["asOf", "warnPercent", "level", "overallLevel", "hostPrompt", "pools", "room", "queued"]);
  if (!Object.keys(value).every((key) => allowedTop.has(key))) return false;
  const allowedHost = /* @__PURE__ */ new Set(["used", "limit", "windowMs", "nextAt", "resetAt", "limited"]);
  if (!Object.keys(host2).every((key) => allowedHost.has(key))) return false;
  const allowedQueued = /* @__PURE__ */ new Set(["mentions", "nextAt", "hostLimited", "reason"]);
  if (!Object.keys(queued).every((key) => allowedQueued.has(key))) return false;
  if (!Object.keys(room.queued).every((key) => allowedQueued.has(key))) return false;
  if (!Object.keys(pools).every((key) => key === "agent" || key === "human" || key === "force" || key === "total")) return false;
  if (!Object.keys(room).every((key) => key === "agent" || key === "queued")) return false;
  return true;
}
function isLeaderStatusKind(value) {
  return value === "done" || value === "waiting" || value === "needs-decision" || value === "blocked" || value === "failed" || value === "other" || value === "unknown";
}
function isLeaderStatusView(value) {
  if (!isRecord(value)) return false;
  if (!isHandle(value.handle)) return false;
  if (value.state !== "reported" && value.state !== "unknown") return false;
  if (!isLeaderStatusKind(value.kind)) return false;
  if (typeof value.label !== "string" || value.label.length > 40) return false;
  if (!isNullableFinite(value.at)) return false;
  for (const key of ["supplement", "progress", "next"]) {
    const field = value[key];
    if (field === void 0) continue;
    if (typeof field !== "string" || field.length > LEADER_STATUS_TEXT_MAX) return false;
    if (/[\u0000-\u001f\u007f]/.test(field)) return false;
  }
  if (value.state === "unknown" && (value.kind !== "unknown" || value.label !== "" || value.at !== null || value.supplement !== void 0 || value.progress !== void 0 || value.next !== void 0)) return false;
  if (value.state === "reported" && (value.kind === "unknown" || !value.label.trim())) return false;
  return Object.keys(value).every((key) => key === "handle" || key === "state" || key === "kind" || key === "label" || key === "at" || key === "supplement" || key === "progress" || key === "next");
}
function isMessageView(value) {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || !value.id) return false;
  if (typeof value.ts !== "number" || !Number.isFinite(value.ts)) return false;
  if (!isAuthorView(value.author)) return false;
  if (typeof value.text !== "string") return false;
  if (!isStringArray(value.mentions)) return false;
  if (value.docRefs !== void 0) {
    if (!Array.isArray(value.docRefs) || value.docRefs.length > 8) return false;
    for (const ref of value.docRefs) {
      if (!isRecord(ref) || typeof ref.id !== "string" || typeof ref.title !== "string" || typeof ref.rev !== "number" || typeof ref.bytes !== "number") return false;
    }
  }
  if (value.topic !== void 0 && (typeof value.topic !== "string" || value.topic.length > 40)) return false;
  if (value.approvalId !== void 0 && (typeof value.approvalId !== "string" || value.approvalId.length > 64)) return false;
  if (value.notice !== void 0 && typeof value.notice !== "boolean") return false;
  return true;
}

// hub/main.ts
var HUB_VERSION = "0.5.3";
var port = Number(process.env.HUB_PORT) || 8787;
var host = process.env.HUB_HOST?.trim() || "127.0.0.1";
var dataDir = process.env.HUB_DATA_DIR?.trim() || path2.join(process.cwd(), "hub-data");
var publicDir = process.env.HUB_PUBLIC_DIR?.trim() || path2.join(path2.dirname(fileURLToPath(import.meta.url)), "public");
var adminToken = process.env.HUB_ADMIN_TOKEN?.trim() || "";
var maxBodyBytes = Number(process.env.HUB_MAX_BODY_BYTES) || 4 * 1024 * 1024;
var ticketWrites = process.env.HUB_ENABLE_TICKET_WRITES === "1";
var normalizedHost = host.replace(/^\[|\]$/g, "");
var origin = hubUrl(process.env.HUB_ORIGIN?.trim() || `http://${normalizedHost.includes(":") ? `[${normalizedHost}]` : normalizedHost}:${port}`).origin;
var wildcardBind = normalizedHost === "0.0.0.0" || normalizedHost === "::";
var allowWildcardBind = process.env.HUB_ALLOW_WILDCARD_BIND === "1";
if (isIP2(normalizedHost) === 0 || wildcardBind && !allowWildcardBind) {
  throw new Error("HUB_HOST must be an IP literal. Wildcard binds require HUB_ALLOW_WILDCARD_BIND=1 and a host firewall allowlist.");
}
if (origin.startsWith("http:") && !isLoopbackAddress(normalizedHost)) {
  throw new Error("An HTTP development Hub must bind to a loopback IP. Network listeners require HTTPS.");
}
var publicOrigin = !isLoopbackAddress(new URL(origin).hostname);
var internetFacingBind = wildcardBind || !isLoopbackAddress(normalizedHost);
var tlsCertFile = process.env.HUB_TLS_CERT_FILE?.trim() || "";
var tlsKeyFile = process.env.HUB_TLS_KEY_FILE?.trim() || "";
if (internetFacingBind && origin.startsWith("http:")) {
  throw new Error("A public Hub origin must use HTTPS.");
}
if (origin.startsWith("https:") && (!tlsCertFile || !tlsKeyFile)) {
  throw new Error("HUB_TLS_CERT_FILE and HUB_TLS_KEY_FILE are required for an HTTPS Hub.");
}
var tlsMaterial = null;
if (origin.startsWith("https:")) {
  const certPem = await fs2.readFile(tlsCertFile);
  const keyPem = await fs2.readFile(tlsKeyFile);
  const certificate = new X509Certificate(certPem);
  const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  const matchedName = isIP2(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname, { subject: "never" });
  if (!matchedName) throw new Error("The TLS certificate SAN does not match HUB_ORIGIN.");
  const now = Date.now();
  if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
    throw new Error("The TLS certificate is not currently valid.");
  }
  const privatePublicKey = createPublicKey2(createPrivateKey2(keyPem)).export({ type: "spki", format: "der" });
  const certificatePublicKey = certificate.publicKey.export({ type: "spki", format: "der" });
  if (privatePublicKey.length !== certificatePublicKey.length || !timingSafeEqual2(privatePublicKey, certificatePublicKey)) {
    throw new Error("The TLS private key does not match the certificate.");
  }
  tlsMaterial = { cert: certPem, key: keyPem };
}
var configuredRanges = process.env.HUB_ALLOWED_CIDRS?.trim() || "";
var allowedRanges = parseAddressRanges(configuredRanges || (isLoopbackAddress(normalizedHost) ? "127.0.0.1/32,::1/128" : ""));
if (!allowedRanges.length) throw new Error("HUB_ALLOWED_CIDRS is required. List the fixed public source IPs/CIDRs for phones and nodes.");
if ((publicOrigin || internetFacingBind) && (allowsEntireAddressFamily(allowedRanges, 4) || allowsEntireAddressFamily(allowedRanges, 6))) {
  throw new Error("HUB_ALLOWED_CIDRS must not allow the entire Internet for a public Hub.");
}
if (!adminToken) {
  console.error("HUB_ADMIN_TOKEN is required. The Hub refuses to start without an admin token.");
  process.exit(1);
}
if (adminToken.length < 32) {
  console.error("HUB_ADMIN_TOKEN must contain at least 32 characters. Generate a random secret before starting the Hub.");
  process.exit(1);
}
var browserAuth = createBrowserAuth(adminToken, origin);
await fs2.mkdir(dataDir, { recursive: true });
var vapidSubject = process.env.HUB_VAPID_SUBJECT?.trim() || `mailto:admin@${new URL(origin).hostname}`;
var vapid = await loadOrCreateVapidKeys(dataDir, vapidSubject);
var db = new DatabaseSync(path2.join(dataDir, "hub.sqlite"));
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec(`
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '',
    secret_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS registration_tokens (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS rooms (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    notify TEXT NOT NULL DEFAULT 'mentions',
    owner TEXT,
    lead_handle TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    doc_count INTEGER NOT NULL DEFAULT 0,
    ticket_count INTEGER NOT NULL DEFAULT 0,
    last_message_json TEXT,
    quota_json TEXT,
    leader_status_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, room_id)
  );

  CREATE TABLE IF NOT EXISTS members (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    handle TEXT NOT NULL,
    joined_at INTEGER NOT NULL DEFAULT 0,
    runtime TEXT NOT NULL DEFAULT 'unknown',
    runtime_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, room_id, handle)
  );

  CREATE TABLE IF NOT EXISTS messages (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    author_json TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    doc_refs_json TEXT,
    notice INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, room_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS messages_room_ts ON messages(node_id, room_id, ts);

  CREATE TABLE IF NOT EXISTS docs (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    title TEXT NOT NULL,
    format TEXT NOT NULL,
    summary TEXT NOT NULL,
    rev INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    author_json TEXT NOT NULL,
    updated_by_json TEXT NOT NULL,
    content TEXT NOT NULL,
    ticket_id TEXT,
    archived_at INTEGER,
    PRIMARY KEY (node_id, room_id, doc_id)
  );

  CREATE TABLE IF NOT EXISTS tickets (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    assignee_json TEXT,
    created_by_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    events_json TEXT NOT NULL,
    due_at INTEGER,
    PRIMARY KEY (node_id, room_id, ticket_id)
  );

  CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    delivered_at INTEGER,
    completed_at INTEGER,
    result_json TEXT,
    error TEXT,
    idempotency_key TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS commands_idempotency
    ON commands(node_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS commands_node_status ON commands(node_id, status, created_at);

  CREATE TABLE IF NOT EXISTS sync_events (
    event_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    received_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    node_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS approvals (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    status TEXT NOT NULL,
    version INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    pushed_at INTEGER,
    PRIMARY KEY (node_id, room_id, approval_id)
  );
  CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, updated_at);
  CREATE INDEX IF NOT EXISTS approvals_room ON approvals(node_id, room_id, status);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expiration_time INTEGER,
    user_agent TEXT
  );
`);
if (!db.prepare("PRAGMA table_info(rooms)").all().some((column) => column.name === "sync_enabled")) {
  db.exec("ALTER TABLE rooms ADD COLUMN sync_enabled INTEGER NOT NULL DEFAULT 1");
}
if (!db.prepare("PRAGMA table_info(messages)").all().some((column) => column.name === "notice")) {
  db.exec("ALTER TABLE messages ADD COLUMN notice INTEGER NOT NULL DEFAULT 0");
}
if (!db.prepare("PRAGMA table_info(rooms)").all().some((column) => column.name === "quota_json")) {
  db.exec("ALTER TABLE rooms ADD COLUMN quota_json TEXT");
}
if (!db.prepare("PRAGMA table_info(rooms)").all().some((column) => column.name === "leader_status_json")) {
  db.exec("ALTER TABLE rooms ADD COLUMN leader_status_json TEXT");
}
if (!db.prepare("PRAGMA table_info(docs)").all().some((column) => column.name === "ticket_id")) {
  db.exec("ALTER TABLE docs ADD COLUMN ticket_id TEXT");
}
if (!db.prepare("PRAGMA table_info(docs)").all().some((column) => column.name === "archived_at")) {
  db.exec("ALTER TABLE docs ADD COLUMN archived_at INTEGER");
}
if (!db.prepare("PRAGMA table_info(tickets)").all().some((column) => column.name === "due_at")) {
  db.exec("ALTER TABLE tickets ADD COLUMN due_at INTEGER");
}
var HttpError = class extends Error {
  status;
  details;
  constructor(status, message, details) {
    super(message);
    this.status = status;
    if (details) this.details = details;
  }
};
var newId = (prefix) => `${prefix}_${Date.now().toString(36)}_${randomBytes3(4).toString("hex")}`;
var hash = (value) => createHash2("sha256").update(value).digest("hex");
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function bearer(req) {
  const value = req.headers.authorization ?? "";
  return value.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : "";
}
function isAdmin(req) {
  return browserAuth.authenticate(req);
}
function nodeFromRequest(req) {
  const token = bearer(req);
  if (!token) throw new HttpError(401, "Node credentials are required.");
  const node = db.prepare("SELECT * FROM nodes WHERE secret_hash = ?").get(hash(token));
  if (!node) throw new HttpError(401, "Unknown node credentials.");
  touchNode(node.id);
  return node;
}
function touchNode(nodeId) {
  db.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?").run(Date.now(), nodeId);
}
function parseJson(body) {
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}
function asString(value, field, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} is invalid.`);
  }
  return value.trim();
}
function optionalString(value, field, max) {
  if (value === void 0 || value === null) return null;
  if (typeof value !== "string" || value.length > max) throw new HttpError(400, `${field} is invalid.`);
  return value.trim() || null;
}
function publicNode(node) {
  const lastSeq = db.prepare("SELECT last_seq FROM sync_state WHERE node_id = ?").get(node.id);
  const roomCount = db.prepare("SELECT count(*) AS n FROM rooms WHERE node_id = ?").get(node.id);
  return {
    id: node.id,
    name: node.name,
    version: node.version,
    status: Date.now() - node.last_seen_at <= NODE_OFFLINE_AFTER_MS ? "online" : "offline",
    createdAt: node.created_at,
    lastSeenAt: node.last_seen_at,
    lastSeq: lastSeq?.last_seq ?? 0,
    roomCount: roomCount.n
  };
}
function roomMembers(nodeId, roomId) {
  const rows = db.prepare("SELECT * FROM members WHERE node_id = ? AND room_id = ? ORDER BY joined_at ASC, handle ASC").all(nodeId, roomId);
  return rows.map((row) => ({
    handle: row.handle,
    joinedAt: row.joined_at,
    runtime: isRuntimeStatus(row.runtime) ? row.runtime : "unknown",
    runtimeAt: row.runtime_at
  }));
}
function parseStoredJson(value) {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
function publicRoom(row) {
  const lastMessage = row.last_message_json ? JSON.parse(row.last_message_json) : null;
  const quota = parseStoredJson(row.quota_json);
  const leaderStatus = parseStoredJson(row.leader_status_json);
  return {
    nodeId: row.node_id,
    syncEnabled: row.sync_enabled === 1,
    roomId: row.room_id,
    name: row.name,
    createdAt: row.created_at,
    notify: isRoomNotify(row.notify) ? row.notify : "mentions",
    ...row.owner ? { owner: row.owner } : {},
    ...row.lead_handle ? { leadHandle: row.lead_handle } : {},
    members: roomMembers(row.node_id, row.room_id),
    messageCount: row.message_count,
    docCount: row.doc_count,
    ticketCount: row.ticket_count,
    lastMessage,
    updatedAt: row.updated_at,
    ...quota && isRoomQuotaSummary(quota) ? { quota } : {},
    ...leaderStatus && isLeaderStatusView(leaderStatus) ? { leaderStatus } : {}
  };
}
function publicMessage(row) {
  return {
    id: row.message_id,
    ts: row.ts,
    author: JSON.parse(row.author_json),
    text: row.text,
    mentions: JSON.parse(row.mentions_json),
    ...row.doc_refs_json ? { docRefs: JSON.parse(row.doc_refs_json) } : {},
    ...row.notice === 1 ? { notice: true } : {}
  };
}
function ticketNumForDoc(nodeId, roomId, ticketId) {
  const row = db.prepare("SELECT num FROM tickets WHERE node_id = ? AND room_id = ? AND ticket_id = ?").get(nodeId, roomId, ticketId);
  return row ? row.num : null;
}
function publicDoc(row) {
  const ticketId = row.ticket_id ?? null;
  const ticketNum = ticketId ? ticketNumForDoc(row.node_id, row.room_id, ticketId) : null;
  return {
    id: row.doc_id,
    title: row.title,
    format: isDocFormat(row.format) ? row.format : "markdown",
    summary: row.summary,
    rev: row.rev,
    bytes: row.bytes,
    updatedAt: row.updated_at,
    author: JSON.parse(row.author_json),
    updatedBy: JSON.parse(row.updated_by_json),
    ticketId,
    archivedAt: row.archived_at ?? null,
    ...ticketNum !== null ? { ticketNum } : {}
  };
}
function publicTicket(row) {
  return {
    id: row.ticket_id,
    num: row.num,
    title: row.title,
    description: row.description,
    status: isTicketStatus(row.status) ? row.status : "open",
    priority: isTicketPriority(row.priority) ? row.priority : "normal",
    assignee: row.assignee_json ? JSON.parse(row.assignee_json) : null,
    createdBy: JSON.parse(row.created_by_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dueAt: row.due_at ?? null,
    events: JSON.parse(row.events_json)
  };
}
function publicCommand(row) {
  return {
    id: row.id,
    nodeId: row.node_id,
    roomId: row.room_id,
    type: row.type,
    payload: JSON.parse(row.payload_json),
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...row.delivered_at ? { deliveredAt: row.delivered_at } : {},
    ...row.completed_at ? { completedAt: row.completed_at } : {},
    ...row.result_json ? { result: JSON.parse(row.result_json) } : {},
    ...row.error ? { error: row.error } : {},
    ...row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}
  };
}
function publicApproval(row) {
  const approval = JSON.parse(row.payload_json);
  return {
    ...approval,
    nodeId: row.node_id,
    nodeName: row.node_name || row.node_id,
    roomName: row.room_name || approval.roomId
  };
}
function approvalRow(nodeId, roomId, approvalId) {
  const row = db.prepare(`
    SELECT a.*, r.name AS room_name, n.name AS node_name
    FROM approvals a
    LEFT JOIN rooms r ON r.node_id = a.node_id AND r.room_id = a.room_id
    LEFT JOIN nodes n ON n.id = a.node_id
    WHERE a.node_id = ? AND a.room_id = ? AND a.approval_id = ?
  `).get(nodeId, roomId, approvalId);
  if (!row) throw new HttpError(404, "Approval not found.");
  return row;
}
function getRoom(nodeId, roomId) {
  const row = db.prepare("SELECT * FROM rooms WHERE node_id = ? AND room_id = ?").get(nodeId, roomId);
  if (!row) throw new HttpError(404, "Room not found.");
  return row;
}
function ensureRoom(nodeId, roomId) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO rooms (node_id, room_id, name, created_at, notify, updated_at)
    VALUES (?, ?, ?, ?, 'mentions', ?)
    ON CONFLICT(node_id, room_id) DO NOTHING
  `).run(nodeId, roomId, roomId, now, now);
}
function refreshMessageStats(nodeId, roomId) {
  const count = db.prepare("SELECT count(*) AS n FROM messages WHERE node_id = ? AND room_id = ?").get(nodeId, roomId);
  const last = db.prepare(`
    SELECT * FROM messages WHERE node_id = ? AND room_id = ?
    ORDER BY ts DESC, message_id DESC LIMIT 1
  `).get(nodeId, roomId);
  db.prepare("UPDATE rooms SET message_count = ?, last_message_json = ?, updated_at = ? WHERE node_id = ? AND room_id = ?").run(count.n, last ? JSON.stringify(publicMessage(last)) : null, Date.now(), nodeId, roomId);
}
function refreshDocCount(nodeId, roomId) {
  const count = db.prepare("SELECT count(*) AS n FROM docs WHERE node_id = ? AND room_id = ?").get(nodeId, roomId);
  db.prepare("UPDATE rooms SET doc_count = ?, updated_at = ? WHERE node_id = ? AND room_id = ?").run(count.n, Date.now(), nodeId, roomId);
}
function refreshTicketCount(nodeId, roomId) {
  const count = db.prepare(`
    SELECT count(*) AS n FROM tickets
    WHERE node_id = ? AND room_id = ? AND status NOT IN ('done', 'cancelled')
  `).get(nodeId, roomId);
  db.prepare("UPDATE rooms SET ticket_count = ?, updated_at = ? WHERE node_id = ? AND room_id = ?").run(count.n, Date.now(), nodeId, roomId);
}
function validateMember(value) {
  if (!isRecord(value) || !isHandle(value.handle)) throw new HttpError(400, "A member handle is invalid.");
  return {
    handle: value.handle,
    joinedAt: typeof value.joinedAt === "number" ? value.joinedAt : 0,
    runtime: isRuntimeStatus(value.runtime) ? value.runtime : "unknown",
    runtimeAt: typeof value.runtimeAt === "number" ? value.runtimeAt : 0
  };
}
function validateRoom(value) {
  if (!isRecord(value)) throw new HttpError(400, "A room snapshot is invalid.");
  const roomId = asString(value.roomId, "roomId", 64);
  const name = asString(value.name, "name", 80);
  const members = Array.isArray(value.members) ? value.members.map(validateMember) : [];
  const last = value.lastMessage;
  const lastMessage = last === null || last === void 0 ? null : (() => {
    if (!isRecord(last) || typeof last.id !== "string" || typeof last.ts !== "number" || !isAuthorView(last.author) || typeof last.text !== "string" || !Array.isArray(last.mentions) || last.notice !== void 0 && typeof last.notice !== "boolean") {
      throw new HttpError(400, "lastMessage is invalid.");
    }
    return {
      id: last.id,
      ts: last.ts,
      author: last.author,
      text: last.text,
      mentions: last.mentions.filter((entry) => typeof entry === "string"),
      ...last.notice === true ? { notice: true } : {}
    };
  })();
  const quota = value.quota === void 0 || value.quota === null ? void 0 : (() => {
    if (!isRoomQuotaSummary(value.quota)) throw new HttpError(400, "The room quota summary is invalid.");
    return value.quota;
  })();
  const leaderStatus = value.leaderStatus === void 0 || value.leaderStatus === null ? void 0 : (() => {
    if (!isLeaderStatusView(value.leaderStatus)) throw new HttpError(400, "The room leader status is invalid.");
    return value.leaderStatus;
  })();
  return {
    roomId,
    name,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : Date.now(),
    notify: isRoomNotify(value.notify) ? value.notify : "mentions",
    ...typeof value.owner === "string" ? { owner: value.owner } : {},
    ...typeof value.leadHandle === "string" ? { leadHandle: value.leadHandle } : {},
    members,
    messageCount: typeof value.messageCount === "number" ? value.messageCount : 0,
    docCount: typeof value.docCount === "number" ? value.docCount : 0,
    ticketCount: typeof value.ticketCount === "number" ? value.ticketCount : 0,
    lastMessage,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : Date.now(),
    ...quota ? { quota } : {},
    ...leaderStatus ? { leaderStatus } : {}
  };
}
function validateDoc(value) {
  if (!isRecord(value)) throw new HttpError(400, "A document snapshot is invalid.");
  const id = asString(value.id, "doc id", 64);
  const title = asString(value.title, "doc title", 120);
  if (!isAuthorView(value.author) || !isAuthorView(value.updatedBy)) {
    throw new HttpError(400, "A document author is invalid.");
  }
  let ticketId = null;
  if (value.ticketId !== void 0 && value.ticketId !== null) {
    if (typeof value.ticketId !== "string" || !value.ticketId || value.ticketId.length > 64 || value.ticketId.trim() !== value.ticketId) {
      throw new HttpError(400, "A document ticketId is invalid.");
    }
    ticketId = value.ticketId;
  }
  let archivedAt = null;
  if (value.archivedAt !== void 0 && value.archivedAt !== null) {
    if (typeof value.archivedAt !== "number" || !Number.isSafeInteger(value.archivedAt) || value.archivedAt < 0 || value.archivedAt > 41024448e5) {
      throw new HttpError(400, "A document archivedAt is invalid.");
    }
    archivedAt = value.archivedAt;
  }
  if (value.ticketNum !== void 0 && value.ticketNum !== null && (typeof value.ticketNum !== "number" || !Number.isSafeInteger(value.ticketNum) || value.ticketNum < 0)) {
    throw new HttpError(400, "A document ticketNum is invalid.");
  }
  return {
    id,
    title,
    format: isDocFormat(value.format) ? value.format : "markdown",
    summary: typeof value.summary === "string" ? value.summary.slice(0, 240) : "",
    rev: typeof value.rev === "number" ? value.rev : 1,
    bytes: typeof value.bytes === "number" ? value.bytes : 0,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : Date.now(),
    author: value.author,
    updatedBy: value.updatedBy,
    content: typeof value.content === "string" ? value.content : "",
    ticketId,
    archivedAt
  };
}
function validateTicket(value) {
  if (!isRecord(value)) throw new HttpError(400, "A ticket snapshot is invalid.");
  const id = asString(value.id, "ticket id", 64);
  const title = asString(value.title, "ticket title", 160);
  if (!isTicketStatus(value.status) || !isTicketPriority(value.priority)) {
    throw new HttpError(400, "A ticket status or priority is invalid.");
  }
  if (!isAuthorView(value.createdBy)) throw new HttpError(400, "A ticket author is invalid.");
  let dueAt = null;
  if (value.dueAt !== void 0 && value.dueAt !== null) {
    if (!isTicketDueAt(value.dueAt)) throw new HttpError(400, "A ticket dueAt is invalid.");
    dueAt = value.dueAt;
  }
  const assignee = value.assignee === null || value.assignee === void 0 ? null : isRecord(value.assignee) && isHandle(value.assignee.handle) ? { handle: value.assignee.handle } : null;
  const events = Array.isArray(value.events) ? value.events.filter((event) => isRecord(event) && typeof event.ts === "number" && typeof event.kind === "string" && isAuthorView(event.by) && typeof event.text === "string").map((event) => ({
    ts: event.ts,
    kind: event.kind,
    by: event.by,
    text: event.text
  })) : [];
  return {
    id,
    num: typeof value.num === "number" ? value.num : 0,
    title,
    description: typeof value.description === "string" ? value.description : "",
    status: value.status,
    priority: value.priority,
    assignee,
    createdBy: value.createdBy,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : Date.now(),
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : Date.now(),
    dueAt,
    events
  };
}
function validateSyncEvent(value) {
  if (!isRecord(value) || typeof value.type !== "string") throw new HttpError(400, "A sync event is invalid.");
  if (value.type === "approval.upsert") {
    if (!isApprovalView(value.approval)) throw new HttpError(400, "An approval snapshot is invalid.");
    const roomId = asString(value.roomId, "roomId", 64);
    if (value.approval.roomId !== roomId) throw new HttpError(400, "An approval roomId does not match its envelope.");
    return { type: "approval.upsert", roomId, approval: value.approval };
  }
  switch (value.type) {
    case "room.upsert":
      return { type: "room.upsert", room: validateRoom(value.room) };
    case "room.delete":
    case "room.pause":
      return { type: value.type, roomId: asString(value.roomId, "roomId", 64) };
    case "message.append":
      if (!isMessageView(value.message)) throw new HttpError(400, "A message is invalid.");
      return { type: "message.append", roomId: asString(value.roomId, "roomId", 64), message: value.message };
    case "doc.upsert":
      return { type: "doc.upsert", roomId: asString(value.roomId, "roomId", 64), doc: validateDoc(value.doc) };
    case "doc.delete":
      return { type: "doc.delete", roomId: asString(value.roomId, "roomId", 64), docId: asString(value.docId, "docId", 64) };
    case "ticket.upsert":
      return { type: "ticket.upsert", roomId: asString(value.roomId, "roomId", 64), ticket: validateTicket(value.ticket) };
    case "ticket.delete":
      return { type: "ticket.delete", roomId: asString(value.roomId, "roomId", 64), ticketId: asString(value.ticketId, "ticketId", 64) };
    case "runtime.update": {
      const roomId = asString(value.roomId, "roomId", 64);
      const members = Array.isArray(value.members) ? value.members : [];
      return {
        type: "runtime.update",
        roomId,
        members: members.map((member) => {
          if (!isRecord(member) || !isHandle(member.handle) || !isRuntimeStatus(member.status)) {
            throw new HttpError(400, "A runtime member is invalid.");
          }
          return {
            handle: member.handle,
            status: member.status,
            at: typeof member.at === "number" ? member.at : Date.now()
          };
        })
      };
    }
    default:
      throw new HttpError(400, `Unknown sync event type "${value.type}".`);
  }
}
function applyEvent(nodeId, event, pushJobs = []) {
  if (event.type === "room.pause") {
    db.prepare("UPDATE rooms SET sync_enabled = 0 WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
    db.prepare("UPDATE commands SET status = 'rejected', completed_at = ?, error = 'Room sync was disabled.' WHERE node_id = ? AND room_id = ? AND status IN ('queued', 'running')").run(Date.now(), nodeId, event.roomId);
    return;
  }
  if (event.type === "room.upsert") {
    db.prepare("UPDATE rooms SET sync_enabled = 1 WHERE node_id = ? AND room_id = ?").run(nodeId, event.room.roomId);
  }
  switch (event.type) {
    case "room.upsert": {
      const room = event.room;
      ensureRoom(nodeId, room.roomId);
      db.prepare(`
        UPDATE rooms SET name = ?, created_at = ?, notify = ?, owner = ?, lead_handle = ?,
          message_count = ?, doc_count = ?, ticket_count = ?, last_message_json = ?,
          quota_json = ?, leader_status_json = ?, updated_at = ?
        WHERE node_id = ? AND room_id = ?
      `).run(
        room.name,
        room.createdAt,
        room.notify,
        room.owner ?? null,
        room.leadHandle ?? null,
        room.messageCount,
        room.docCount,
        room.ticketCount,
        room.lastMessage ? JSON.stringify(room.lastMessage) : null,
        room.quota ? JSON.stringify(room.quota) : null,
        room.leaderStatus ? JSON.stringify(room.leaderStatus) : null,
        room.updatedAt,
        nodeId,
        room.roomId
      );
      db.prepare("DELETE FROM members WHERE node_id = ? AND room_id = ?").run(nodeId, room.roomId);
      const insertMember = db.prepare(`
        INSERT INTO members (node_id, room_id, handle, joined_at, runtime, runtime_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const member of room.members) {
        insertMember.run(nodeId, room.roomId, member.handle, member.joinedAt, member.runtime, member.runtimeAt);
      }
      return;
    }
    case "room.delete": {
      db.prepare("DELETE FROM messages WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
      db.prepare("DELETE FROM docs WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
      db.prepare("DELETE FROM tickets WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
      db.prepare("DELETE FROM approvals WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
      db.prepare("DELETE FROM members WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
      db.prepare("DELETE FROM rooms WHERE node_id = ? AND room_id = ?").run(nodeId, event.roomId);
      return;
    }
    case "message.append": {
      ensureRoom(nodeId, event.roomId);
      const message = event.message;
      db.prepare(`
        INSERT INTO messages (node_id, room_id, message_id, ts, author_json, text, mentions_json, doc_refs_json, notice)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, message_id) DO UPDATE SET
          ts = excluded.ts, author_json = excluded.author_json, text = excluded.text,
          mentions_json = excluded.mentions_json, doc_refs_json = excluded.doc_refs_json,
          notice = excluded.notice
      `).run(
        nodeId,
        event.roomId,
        message.id,
        message.ts,
        JSON.stringify(message.author),
        message.text,
        JSON.stringify(message.mentions),
        message.docRefs ? JSON.stringify(message.docRefs) : null,
        message.notice === true ? 1 : 0
      );
      refreshMessageStats(nodeId, event.roomId);
      return;
    }
    case "doc.upsert": {
      ensureRoom(nodeId, event.roomId);
      const doc = event.doc;
      db.prepare(`
        INSERT INTO docs (node_id, room_id, doc_id, title, format, summary, rev, bytes, updated_at, author_json, updated_by_json, content, ticket_id, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, doc_id) DO UPDATE SET
          title = excluded.title, format = excluded.format, summary = excluded.summary,
          rev = excluded.rev, bytes = excluded.bytes, updated_at = excluded.updated_at,
          author_json = excluded.author_json, updated_by_json = excluded.updated_by_json,
          content = excluded.content, ticket_id = excluded.ticket_id, archived_at = excluded.archived_at
      `).run(
        nodeId,
        event.roomId,
        doc.id,
        doc.title,
        doc.format,
        doc.summary,
        doc.rev,
        doc.bytes,
        doc.updatedAt,
        JSON.stringify(doc.author),
        JSON.stringify(doc.updatedBy),
        doc.content,
        doc.ticketId ?? null,
        doc.archivedAt ?? null
      );
      refreshDocCount(nodeId, event.roomId);
      return;
    }
    case "doc.delete": {
      db.prepare("DELETE FROM docs WHERE node_id = ? AND room_id = ? AND doc_id = ?").run(nodeId, event.roomId, event.docId);
      refreshDocCount(nodeId, event.roomId);
      return;
    }
    case "ticket.upsert": {
      ensureRoom(nodeId, event.roomId);
      const ticket = event.ticket;
      db.prepare(`
        INSERT INTO tickets (node_id, room_id, ticket_id, num, title, description, status, priority, assignee_json, created_by_json, created_at, updated_at, events_json, due_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, ticket_id) DO UPDATE SET
          num = excluded.num, title = excluded.title, description = excluded.description,
          status = excluded.status, priority = excluded.priority, assignee_json = excluded.assignee_json,
          created_by_json = excluded.created_by_json, created_at = excluded.created_at,
          updated_at = excluded.updated_at, events_json = excluded.events_json, due_at = excluded.due_at
      `).run(
        nodeId,
        event.roomId,
        ticket.id,
        ticket.num,
        ticket.title,
        ticket.description,
        ticket.status,
        ticket.priority,
        ticket.assignee ? JSON.stringify(ticket.assignee) : null,
        JSON.stringify(ticket.createdBy),
        ticket.createdAt,
        ticket.updatedAt,
        JSON.stringify(ticket.events),
        ticket.dueAt ?? null
      );
      refreshTicketCount(nodeId, event.roomId);
      return;
    }
    case "ticket.delete": {
      db.prepare("DELETE FROM tickets WHERE node_id = ? AND room_id = ? AND ticket_id = ?").run(nodeId, event.roomId, event.ticketId);
      refreshTicketCount(nodeId, event.roomId);
      return;
    }
    case "approval.upsert": {
      ensureRoom(nodeId, event.roomId);
      const approval = event.approval;
      const existing = db.prepare(`
        SELECT * FROM approvals WHERE node_id = ? AND room_id = ? AND approval_id = ?
      `).get(nodeId, event.roomId, approval.id);
      if (existing && existing.version >= approval.version) return;
      const pushedAt = existing?.pushed_at ?? null;
      db.prepare(`
        INSERT INTO approvals (node_id, room_id, approval_id, status, version, payload_json, updated_at, pushed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, approval_id) DO UPDATE SET
          status = excluded.status,
          version = excluded.version,
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `).run(
        nodeId,
        event.roomId,
        approval.id,
        approval.status,
        approval.version,
        JSON.stringify(approval),
        Date.now(),
        pushedAt
      );
      if (approval.status === "pending" && approval.expiresAt > Date.now() && pushedAt === null) {
        db.prepare("UPDATE approvals SET pushed_at = ? WHERE node_id = ? AND room_id = ? AND approval_id = ?").run(Date.now(), nodeId, event.roomId, approval.id);
        const room = db.prepare("SELECT name FROM rooms WHERE node_id = ? AND room_id = ?").get(nodeId, event.roomId);
        const count = db.prepare(`
          SELECT count(*) AS n FROM approvals
          WHERE node_id = ? AND room_id = ? AND status = 'pending'
        `).get(nodeId, event.roomId);
        pushJobs.push({
          nodeId,
          roomId: event.roomId,
          roomName: room?.name || event.roomId,
          count: count.n
        });
      }
      return;
    }
    case "runtime.update": {
      ensureRoom(nodeId, event.roomId);
      const update = db.prepare(`
        INSERT INTO members (node_id, room_id, handle, runtime, runtime_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, handle) DO UPDATE SET
          runtime = excluded.runtime, runtime_at = excluded.runtime_at
      `);
      for (const member of event.members) {
        update.run(nodeId, event.roomId, member.handle, member.status, member.at);
      }
      return;
    }
  }
}
var pushQueue = [];
var pushDraining = false;
function enqueueApprovalPush(job) {
  pushQueue.push(job);
  void drainPushQueue();
}
function pushSubscriptions() {
  const rows = db.prepare("SELECT * FROM push_subscriptions ORDER BY created_at ASC LIMIT 200").all();
  return rows.map((row) => ({
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    expirationTime: row.expiration_time
  }));
}
async function deliverPush(payload) {
  console.log(`Agent Rooms Hub: push payload ${JSON.stringify(payload)}`);
  const subscriptions = pushSubscriptions();
  let sent = 0;
  let failed = 0;
  for (const subscription of subscriptions) {
    const result = await sendWebPush(subscription, payload, vapid);
    if (result.ok) {
      sent += 1;
    } else {
      failed += 1;
      let host2 = "unknown";
      try {
        host2 = new URL(subscription.endpoint).host;
      } catch {
      }
      console.warn(`Agent Rooms Hub: push failed for ${host2}: ${result.error || result.status || "unknown error"}`);
    }
  }
  return { sent, failed };
}
async function drainPushQueue() {
  if (pushDraining) return;
  pushDraining = true;
  try {
    while (pushQueue.length) {
      const job = pushQueue.shift();
      await deliverPush({
        v: 1,
        type: "approval.pending",
        nodeId: job.nodeId,
        roomId: job.roomId,
        roomName: job.roomName,
        count: job.count
      });
    }
  } finally {
    pushDraining = false;
    if (pushQueue.length) void drainPushQueue();
  }
}
async function sendTestPush() {
  const subscriptions = pushSubscriptions();
  const result = await deliverPush({ v: 1, type: "push.test" });
  return { ok: true, ...result, subscriptions: subscriptions.length };
}
async function syncBatch(node, body) {
  const input = parseJson(body);
  if (!Array.isArray(input.events) || input.events.length > MAX_SYNC_EVENTS_PER_BATCH) {
    throw new HttpError(400, `events must be an array of at most ${MAX_SYNC_EVENTS_PER_BATCH}.`);
  }
  let accepted = 0;
  let duplicates = 0;
  let lastSeq = 0;
  const pushJobs = [];
  db.exec("BEGIN");
  try {
    for (const envelope of input.events) {
      if (!isRecord(envelope)) throw new HttpError(400, "A sync event envelope is invalid.");
      const eventId = asString(envelope.eventId, "eventId", 120);
      if (typeof envelope.seq !== "number" || !Number.isFinite(envelope.seq)) {
        throw new HttpError(400, "A sync event seq is invalid.");
      }
      const storedId = `${node.id}:${eventId}`;
      const existing = db.prepare("SELECT 1 FROM sync_events WHERE event_id = ?").get(storedId);
      if (existing) {
        duplicates += 1;
        continue;
      }
      const event = validateSyncEvent(envelope.event);
      applyEvent(node.id, event, pushJobs);
      db.prepare("INSERT INTO sync_events (event_id, node_id, seq, received_at) VALUES (?, ?, ?, ?)").run(storedId, node.id, envelope.seq, Date.now());
      accepted += 1;
      lastSeq = Math.max(lastSeq, envelope.seq);
    }
    const state = db.prepare("SELECT last_seq FROM sync_state WHERE node_id = ?").get(node.id);
    const nextSeq = Math.max(state?.last_seq ?? 0, lastSeq);
    db.prepare(`
      INSERT INTO sync_state (node_id, last_seq) VALUES (?, ?)
      ON CONFLICT(node_id) DO UPDATE SET last_seq = excluded.last_seq
    `).run(node.id, nextSeq);
    db.exec("COMMIT");
    for (const job of pushJobs) enqueueApprovalPush(job);
    return { accepted, duplicates, lastSeq: nextSeq };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
async function pollCommands(node, url) {
  expireCommands();
  const wait = Math.min(25, Math.max(0, Number(url.searchParams.get("wait")) || 0));
  const deadline = Date.now() + wait * 1e3;
  do {
    const active = db.prepare("SELECT secret_hash FROM nodes WHERE id = ?").get(node.id);
    if (!active || active.secret_hash !== node.secret_hash) throw new HttpError(401, "Node access was revoked.");
    const rows = db.prepare(`
      SELECT * FROM commands
      WHERE node_id = ? AND expires_at > ?
        AND (
          status = 'queued'
          OR (status = 'running' AND COALESCE(delivered_at, 0) < ?)
        )
      ORDER BY created_at ASC LIMIT ?
    `).all(node.id, Date.now(), Date.now() - 2 * 60 * 1e3, MAX_COMMANDS_PER_POLL);
    if (rows.length) return { commands: rows.map(publicCommand) };
    if (Date.now() >= deadline) return { commands: [] };
    await sleep(1e3);
  } while (Date.now() < deadline);
  return { commands: [] };
}
function commandForNode(node, commandId) {
  const row = db.prepare("SELECT * FROM commands WHERE id = ? AND node_id = ?").get(commandId, node.id);
  if (!row) throw new HttpError(404, "Command not found.");
  return row;
}
function ackCommand(node, commandId, body) {
  expireCommands();
  const input = parseJson(body);
  if (input.status !== "running") throw new HttpError(400, 'status must be "running".');
  const row = commandForNode(node, commandId);
  if (!["queued", "running"].includes(row.status)) throw new HttpError(409, "This command is no longer executable.");
  if (row.status === "queued" || row.status === "running") {
    db.prepare("UPDATE commands SET status = ?, delivered_at = ? WHERE id = ?").run("running", Date.now(), row.id);
  }
  return publicCommand(commandForNode(node, commandId));
}
function finishCommand(node, commandId, body) {
  const input = parseJson(body);
  if (input.status !== "succeeded" && input.status !== "failed" && input.status !== "rejected") {
    throw new HttpError(400, "status must be succeeded, failed or rejected.");
  }
  const row = commandForNode(node, commandId);
  if (row.status === "succeeded" || row.status === "failed" || row.status === "rejected" || row.status === "expired") {
    return publicCommand(row);
  }
  const error = typeof input.error === "string" ? input.error.slice(0, 2e3) : null;
  db.prepare(`
    UPDATE commands SET status = ?, completed_at = ?, result_json = ?, error = ?
    WHERE id = ?
  `).run(
    input.status,
    Date.now(),
    input.result === void 0 ? null : JSON.stringify(input.result),
    error,
    row.id
  );
  return publicCommand(commandForNode(node, commandId));
}
function listNodes() {
  const rows = db.prepare("SELECT * FROM nodes ORDER BY created_at ASC").all();
  return rows.map(publicNode);
}
function listRooms(url) {
  const nodeId = url.searchParams.get("nodeId") ?? "";
  const rows = nodeId ? db.prepare("SELECT * FROM rooms WHERE node_id = ? ORDER BY updated_at DESC").all(nodeId) : db.prepare("SELECT * FROM rooms ORDER BY updated_at DESC").all();
  return { rooms: rows.map(publicRoom) };
}
function roomDetail(nodeId, roomId, url) {
  const room = getRoom(nodeId, roomId);
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
  const messages = db.prepare(`
    SELECT * FROM messages WHERE node_id = ? AND room_id = ?
    ORDER BY ts DESC, message_id DESC LIMIT ?
  `).all(nodeId, roomId, limit).reverse();
  const docs = db.prepare("SELECT * FROM docs WHERE node_id = ? AND room_id = ? ORDER BY updated_at DESC").all(nodeId, roomId).map(publicDoc);
  const tickets = db.prepare("SELECT * FROM tickets WHERE node_id = ? AND room_id = ? ORDER BY updated_at DESC").all(nodeId, roomId).map(publicTicket);
  const docCounts = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archived,
      count(*) AS total
    FROM docs WHERE node_id = ? AND room_id = ?
  `).get(nodeId, roomId);
  return {
    room: publicRoom(room),
    messages: messages.map(publicMessage),
    docs,
    docCounts: { active: docCounts.active, archived: docCounts.archived, total: docCounts.total },
    tickets,
    ticketWrites
  };
}
function docDetail(nodeId, roomId, docId) {
  const row = db.prepare("SELECT * FROM docs WHERE node_id = ? AND room_id = ? AND doc_id = ?").get(nodeId, roomId, docId);
  if (!row) throw new HttpError(404, "Document not found.");
  return { doc: publicDoc(row), content: row.content };
}
function createRegistrationToken(body) {
  const input = parseJson(body);
  const ttl = typeof input.ttlSeconds === "number" && input.ttlSeconds > 0 ? Math.min(input.ttlSeconds * 1e3, 24 * 60 * 60 * 1e3) : REGISTRATION_TTL_MS;
  const token = randomBytes3(24).toString("base64url");
  const now = Date.now();
  db.prepare("INSERT INTO registration_tokens (token_hash, created_at, expires_at) VALUES (?, ?, ?)").run(hash(token), now, now + ttl);
  return { token, expiresAt: now + ttl };
}
function registerNode(body) {
  const input = parseJson(body);
  const token = typeof input.token === "string" ? input.token.trim() : "";
  const name = asString(input.name, "name", 80);
  const version = optionalString(input.version, "version", 40) ?? "";
  if (!token) throw new HttpError(401, "A registration token is required.");
  const now = Date.now();
  const row = db.prepare(`
    SELECT * FROM registration_tokens
    WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
  `).get(hash(token), now);
  if (!row) throw new HttpError(401, "The registration token is invalid or expired.");
  db.prepare("UPDATE registration_tokens SET used_at = ? WHERE token_hash = ?").run(now, row.token_hash);
  const nodeId = newId("node");
  const nodeSecret = randomBytes3(32).toString("base64url");
  db.prepare(`
    INSERT INTO nodes (id, name, version, secret_hash, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(nodeId, name, version, hash(nodeSecret), now, now);
  return {
    nodeId,
    nodeSecret,
    protocolVersion: REMOTE_PROTOCOL_VERSION
  };
}
function queueCommand(nodeId, roomId, type, payload, idempotencyKey, allowOffline) {
  const node = db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
  if (!node) throw new HttpError(404, "Node not found.");
  if (!allowOffline && Date.now() - node.last_seen_at > NODE_OFFLINE_AFTER_MS) {
    throw new HttpError(409, "The machine is offline. No command was queued.");
  }
  const command = {
    id: newId("cmd"),
    nodeId,
    roomId,
    createdAt: Date.now(),
    expiresAt: Date.now() + COMMAND_TTL_MS
  };
  db.prepare(`
    INSERT INTO commands (id, node_id, room_id, type, payload_json, status, created_at, expires_at, idempotency_key)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(
    command.id,
    nodeId,
    roomId,
    type,
    JSON.stringify(payload),
    command.createdAt,
    command.expiresAt,
    idempotencyKey
  );
  return db.prepare("SELECT * FROM commands WHERE id = ?").get(command.id);
}
var TICKET_DUE_MIN_NODE_VERSION = "0.5.2";
function parseSemver(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(value.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part))) return null;
  return { major, minor, patch, prerelease: Boolean(match[4]) };
}
function semverAtLeast(version, required) {
  const left = parseSemver(version);
  const right = parseSemver(required);
  if (!left || !right) return false;
  if (left.major !== right.major) return left.major > right.major;
  if (left.minor !== right.minor) return left.minor > right.minor;
  if (left.patch !== right.patch) return left.patch > right.patch;
  return !left.prerelease || right.prerelease;
}
function createCommand(nodeId, roomId, body) {
  if (getRoom(nodeId, roomId).sync_enabled !== 1) throw new HttpError(403, "Room sync was disabled. The stored copy is read-only.");
  const input = parseJson(body);
  if (!isCommandInput(input)) throw new HttpError(400, "The command payload is invalid.");
  if (input.type !== "message.post" && !ticketWrites) throw new HttpError(403, "Remote ticket writes are disabled.");
  if ((input.type === "ticket.create" || input.type === "ticket.update") && Object.prototype.hasOwnProperty.call(input.payload, "dueAt") && input.payload.dueAt !== void 0) {
    const node = db.prepare("SELECT version FROM nodes WHERE id = ?").get(nodeId);
    const version = (node?.version || "").trim();
    if (!semverAtLeast(version, TICKET_DUE_MIN_NODE_VERSION)) {
      throw new HttpError(
        400,
        `This node (version ${version || "unknown"}) does not support ticket due times. Upgrade it to ${TICKET_DUE_MIN_NODE_VERSION} or later.`
      );
    }
  }
  const idempotencyKey = typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() ? input.idempotencyKey.trim().slice(0, 120) : null;
  if (idempotencyKey) {
    const existing = db.prepare("SELECT * FROM commands WHERE node_id = ? AND idempotency_key = ?").get(nodeId, idempotencyKey);
    if (existing) {
      if (existing.room_id !== roomId || existing.type !== input.type || existing.payload_json !== JSON.stringify(input.payload)) {
        throw new HttpError(409, "This idempotency key was already used for another request.");
      }
      return publicCommand(existing);
    }
  }
  return publicCommand(queueCommand(nodeId, roomId, input.type, input.payload, idempotencyKey, false));
}
function listApprovals(url, scope) {
  const rawStatus = (url.searchParams.get("status") || "").trim();
  if (rawStatus && !isApprovalStatus(rawStatus)) throw new HttpError(400, "status is invalid.");
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const scopeWhere = scope ? "a.node_id = ? AND a.room_id = ?" : "";
  const scopeParams = scope ? [scope.nodeId, scope.roomId] : [];
  const select = `
    SELECT a.*, r.name AS room_name, n.name AS node_name
    FROM approvals a
    LEFT JOIN rooms r ON r.node_id = a.node_id AND r.room_id = a.room_id
    LEFT JOIN nodes n ON n.id = a.node_id
  `;
  let rows;
  if (rawStatus) {
    const where = [scopeWhere, "a.status = ?"].filter(Boolean).join(" AND ");
    rows = db.prepare(`${select} WHERE ${where} ORDER BY a.updated_at DESC LIMIT ?`).all(...scopeParams, rawStatus, limit);
  } else {
    const pendingWhere = [scopeWhere, "a.status = 'pending'"].filter(Boolean).join(" AND ");
    const pending = db.prepare(`${select} WHERE ${pendingWhere} ORDER BY a.updated_at DESC LIMIT ?`).all(...scopeParams, Math.min(limit, 100));
    const decidedWhere = [scopeWhere, "a.status <> 'pending'"].filter(Boolean).join(" AND ");
    const decided = db.prepare(`${select} WHERE ${decidedWhere} ORDER BY a.updated_at DESC LIMIT ?`).all(...scopeParams, Math.min(limit, 20));
    rows = [...pending, ...decided];
  }
  const countWhere = [scopeWhere, "status = 'pending'"].filter(Boolean).join(" AND ");
  const pendingCount = db.prepare(`SELECT count(*) AS n FROM approvals a WHERE ${countWhere}`).get(...scopeParams);
  return { approvals: rows.map(publicApproval), pendingCount: pendingCount.n };
}
function hubInquiryAnswers(approval, raw) {
  const questions = approval.questions ?? [];
  const errors = collectInquiryAnswerErrors(questions, raw);
  if (errors.length) {
    const first = errors[0];
    throw new HttpError(
      400,
      first.questionId ? `Question "${first.questionId}": ${first.message}` : first.message,
      { questionId: first.questionId, errors }
    );
  }
  const canonical = normalizeInquiryAnswers(questions, raw);
  if (!canonical) throw new HttpError(400, "The answers for this inquiry group are invalid.");
  return canonical;
}
function decideApproval(nodeId, roomId, approvalId, req, body) {
  const room = getRoom(nodeId, roomId);
  if (room.sync_enabled !== 1) throw new HttpError(403, "Room sync was disabled. The stored copy is read-only.");
  const row = approvalRow(nodeId, roomId, approvalId);
  const approval = JSON.parse(row.payload_json);
  const input = parseJson(body);
  if (!isApprovalDecidePayload({
    approvalId,
    value: input.value,
    ...input.answers !== void 0 ? { answers: input.answers } : {},
    message: input.message,
    decisionId: input.decisionId,
    expectedVersion: input.expectedVersion,
    sourceIp: input.sourceIp
  })) {
    throw new HttpError(400, "The decision payload is invalid.");
  }
  const decisionId = input.decisionId;
  const isGroup = approval.kind === INQUIRY_GROUP_KIND;
  if (!isGroup && input.answers !== void 0) {
    throw new HttpError(400, "answers is only valid for an inquiry-group decision.");
  }
  const answers = isGroup ? hubInquiryAnswers(approval, input.answers) : void 0;
  const value = isGroup ? "" : input.value;
  const message = typeof input.message === "string" ? input.message.trim() : "";
  const expectedVersion = typeof input.expectedVersion === "number" ? input.expectedVersion : void 0;
  const idempotencyKey = `approval.decide:${decisionId}`;
  const existing = db.prepare("SELECT * FROM commands WHERE node_id = ? AND idempotency_key = ?").get(nodeId, idempotencyKey);
  if (existing) {
    let previous = {};
    try {
      previous = JSON.parse(existing.payload_json);
    } catch {
    }
    if (previous.approvalId !== approvalId || previous.value !== value || (previous.message ?? "") !== message || (previous.expectedVersion ?? void 0) !== expectedVersion || JSON.stringify(previous.answers ?? null) !== JSON.stringify(answers ?? null)) {
      throw new HttpError(409, "This decision id was already used for another approval, value, answer set or expectedVersion.", {
        code: "decision_conflict"
      });
    }
    return { command: publicCommand(existing), approval: publicApproval(row) };
  }
  if (approval.status !== "pending") {
    throw new HttpError(409, `The approval is already ${approval.status}.`);
  }
  if (isGroup && expectedVersion === void 0) {
    throw new HttpError(400, "expectedVersion is required for an inquiry-group decision.");
  }
  if (expectedVersion !== void 0 && expectedVersion !== approval.version) {
    throw new HttpError(409, "The approval changed. Refresh before deciding.");
  }
  if (!isGroup) {
    if (approval.kind === "approval" && value !== "approve" && value !== "deny") {
      throw new HttpError(400, "An approval value must be approve or deny.");
    }
    if (approval.kind === "inquiry" && !value.trim()) {
      throw new HttpError(400, "An inquiry needs an answer.");
    }
  }
  const sourceIp = typeof req.socket.remoteAddress === "string" ? req.socket.remoteAddress.replace(/^::ffff:/, "") : void 0;
  const payload = {
    approvalId,
    value,
    ...answers ? { answers } : {},
    decisionId,
    ...message ? { message } : {},
    ...expectedVersion !== void 0 ? { expectedVersion } : {},
    ...sourceIp ? { sourceIp } : {}
  };
  const command = queueCommand(nodeId, roomId, "approval.decide", payload, idempotencyKey, true);
  console.log(`Agent Rooms Hub: approval decision queued ${command.id} ${approvalId} (${decisionId})`);
  return { command: publicCommand(command), approval: publicApproval(row) };
}
function expireCommands() {
  const now = Date.now();
  db.prepare(`
    UPDATE commands
    SET status = 'expired', completed_at = ?, error = 'The command expired before the node ran it.'
    WHERE status IN ('queued', 'running') AND expires_at <= ?
  `).run(now, now);
  db.prepare(`
    UPDATE commands
    SET status = 'failed', completed_at = ?, error = 'The node stopped reporting before it returned a result.'
    WHERE status = 'running' AND delivered_at IS NOT NULL AND delivered_at < ?
  `).run(now, now - 15 * 60 * 1e3);
}
function getCommand(commandId) {
  expireCommands();
  const row = db.prepare("SELECT * FROM commands WHERE id = ?").get(commandId);
  if (!row) throw new HttpError(404, "Command not found.");
  return publicCommand(row);
}
function listCommands(url) {
  expireCommands();
  const nodeId = url.searchParams.get("nodeId") ?? "";
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
  const rows = nodeId ? db.prepare("SELECT * FROM commands WHERE node_id = ? ORDER BY created_at DESC LIMIT ?").all(nodeId, limit) : db.prepare("SELECT * FROM commands ORDER BY created_at DESC LIMIT ?").all(limit);
  return { commands: rows.map(publicCommand) };
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) throw new HttpError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function json(res, status, value) {
  const body = JSON.stringify(externalSessionPayload(value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store"
  });
  res.end(body);
}
async function route(req, res) {
  if (!addressAllowed(req.socket.remoteAddress ?? "", allowedRanges)) {
    throw new HttpError(403, "The client IP is not allowed by HUB_ALLOWED_CIDRS.");
  }
  if (req.headers.host !== new URL(origin).host) throw new HttpError(403, "Unexpected Hub host. Use its configured origin.");
  if (req.headers.origin && req.headers.origin !== origin) throw new HttpError(403, "Cross-origin access is not allowed.");
  const url = new URL(req.url ?? "/", origin);
  const method = req.method ?? "GET";
  if (["POST", "PATCH", "PUT"].includes(method) && !req.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "Use application/json.");
  }
  if (url.pathname === "/v1/auth/login" && method === "POST") {
    const input = parseJson(await readBody(req));
    const answer = browserAuth.login(req, res, input.token);
    json(res, answer.status, answer.body);
    return;
  }
  if (url.pathname === "/v1/auth/session" && method === "GET") {
    const session = browserAuth.read(req);
    if (!session) throw new HttpError(401, "Sign in to the Hub.");
    json(res, 200, { csrf: session.csrf, expiresAt: session.expires, ticketWrites });
    return;
  }
  if (url.pathname === "/v1/auth/logout" && method === "POST") {
    if (!browserAuth.csrfAllowed(req)) throw new HttpError(403, "Invalid session or CSRF token.");
    browserAuth.logout(req, res);
    json(res, 200, { ok: true });
    return;
  }
  if ((url.pathname === "/" || url.pathname === "/index.html") && method === "GET") {
    try {
      const nonce = randomBytes3(18).toString("base64");
      const page = (await fs2.readFile(path2.join(publicDir, "index.html"), "utf8")).replace("<script>", `<script nonce="${nonce}">`);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(page),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "content-security-policy": `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
      });
      res.end(page);
    } catch {
      json(res, 503, { error: "The Hub console is not installed (missing hub/public/index.html)." });
    }
    return;
  }
  if (url.pathname === "/favicon.ico" && method === "GET") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (method === "GET" && ["/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"].includes(url.pathname)) {
    const name = url.pathname.slice(1);
    const types = {
      "manifest.webmanifest": "application/manifest+json",
      "sw.js": "text/javascript; charset=utf-8",
      "icon-192.png": "image/png",
      "icon-512.png": "image/png",
      "apple-touch-icon.png": "image/png"
    };
    try {
      const body = await fs2.readFile(path2.join(publicDir, name));
      res.writeHead(200, {
        "content-type": types[name],
        "content-length": body.length,
        "cache-control": name === "sw.js" ? "no-cache" : "no-store",
        "x-content-type-options": "nosniff",
        ...name === "sw.js" ? { "service-worker-allowed": "/" } : {}
      });
      res.end(body);
    } catch {
      json(res, 404, { error: `${name} is not installed.` });
    }
    return;
  }
  if (url.pathname === "/v1/push/public-key" && method === "GET") {
    json(res, 200, { publicKey: vapid.publicKey });
    return;
  }
  if (url.pathname === "/v1/push/subscribe" && method === "POST") {
    if (!isAdmin(req)) throw new HttpError(401, "Admin credentials are required.");
    let subscription;
    try {
      subscription = normalizePushSubscription(parseJson(await readBody(req)));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "A push subscription is invalid.");
    }
    const now = Date.now();
    db.prepare(`
      INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, updated_at, expiration_time, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        updated_at = excluded.updated_at,
        expiration_time = excluded.expiration_time,
        user_agent = excluded.user_agent
    `).run(
      subscription.endpoint,
      subscription.p256dh,
      subscription.auth,
      now,
      now,
      subscription.expirationTime,
      String(req.headers["user-agent"] || "").slice(0, 300)
    );
    json(res, 201, { ok: true });
    return;
  }
  if (url.pathname === "/v1/push/unsubscribe" && method === "POST") {
    if (!isAdmin(req)) throw new HttpError(401, "Admin credentials are required.");
    const input = parseJson(await readBody(req));
    if (typeof input.endpoint !== "string" || !input.endpoint) throw new HttpError(400, "endpoint is required.");
    db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(input.endpoint);
    json(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/v1/push/test" && method === "POST") {
    if (!isAdmin(req)) throw new HttpError(401, "Admin credentials are required.");
    json(res, 201, await sendTestPush());
    return;
  }
  if (url.pathname === "/health" && method === "GET") {
    json(res, 200, {
      ok: true,
      name: "agent-rooms-hub",
      version: HUB_VERSION,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      capabilities: [...HUB_CAPABILITIES],
      now: Date.now()
    });
    return;
  }
  if (url.pathname === "/v1/nodes/register" && method === "POST") {
    json(res, 200, registerNode(await readBody(req)));
    return;
  }
  if (url.pathname === "/v1/admin/registration-tokens" && method === "POST") {
    if (!isAdmin(req)) throw new HttpError(401, "Admin credentials are required.");
    json(res, 200, createRegistrationToken(await readBody(req)));
    return;
  }
  if (url.pathname.startsWith("/v1/admin/")) {
    if (!isAdmin(req)) throw new HttpError(401, "Admin credentials are required.");
    if (url.pathname === "/v1/admin/approvals" && method === "GET") {
      json(res, 200, listApprovals(url));
      return;
    }
    const approvalDecide = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)\/decide$/);
    if (approvalDecide && method === "POST") {
      json(res, 200, decideApproval(
        decodeURIComponent(approvalDecide[1]),
        decodeURIComponent(approvalDecide[2]),
        decodeURIComponent(approvalDecide[3]),
        req,
        await readBody(req)
      ));
      return;
    }
    const approvalDetail = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)$/);
    if (approvalDetail && method === "GET") {
      json(res, 200, {
        approval: publicApproval(approvalRow(
          decodeURIComponent(approvalDetail[1]),
          decodeURIComponent(approvalDetail[2]),
          decodeURIComponent(approvalDetail[3])
        ))
      });
      return;
    }
    const approvalList = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals$/);
    if (approvalList && method === "GET") {
      json(res, 200, listApprovals(url, {
        nodeId: decodeURIComponent(approvalList[1]),
        roomId: decodeURIComponent(approvalList[2])
      }));
      return;
    }
    if (url.pathname === "/v1/admin/nodes" && method === "GET") {
      json(res, 200, { nodes: listNodes() });
      return;
    }
    const revoke = url.pathname.match(/^\/v1\/admin\/nodes\/([^/]+)\/revoke$/);
    if (revoke && method === "POST") {
      const nodeId = decodeURIComponent(revoke[1]);
      const changed = db.prepare("UPDATE nodes SET secret_hash = ?, last_seen_at = 0 WHERE id = ?").run(hash(randomBytes3(32).toString("hex")), nodeId);
      if (!changed.changes) throw new HttpError(404, "Node not found.");
      db.prepare("UPDATE rooms SET sync_enabled = 0 WHERE node_id = ?").run(nodeId);
      db.prepare("UPDATE commands SET status = 'rejected', completed_at = ?, error = 'Node access was revoked.' WHERE node_id = ? AND status IN ('queued', 'running')").run(Date.now(), nodeId);
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/v1/admin/rooms" && method === "GET") {
      json(res, 200, listRooms(url));
      return;
    }
    if (url.pathname === "/v1/admin/commands" && method === "GET") {
      json(res, 200, listCommands(url));
      return;
    }
    const commandMatch = url.pathname.match(/^\/v1\/admin\/commands\/([^/]+)$/);
    if (commandMatch && method === "GET") {
      json(res, 200, getCommand(decodeURIComponent(commandMatch[1])));
      return;
    }
    const roomMatch = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)(?:\/(docs)\/([^/]+))?$/);
    if (roomMatch) {
      const nodeId = decodeURIComponent(roomMatch[1]);
      const roomId = decodeURIComponent(roomMatch[2]);
      if (roomMatch[3] === "docs" && roomMatch[4] && method === "GET") {
        json(res, 200, docDetail(nodeId, roomId, decodeURIComponent(roomMatch[4])));
        return;
      }
      if (method === "GET") {
        json(res, 200, roomDetail(nodeId, roomId, url));
        return;
      }
      if (method === "POST" && url.pathname.endsWith("/commands")) {
      }
    }
    const commandCreateMatch = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/commands$/);
    if (commandCreateMatch && method === "POST") {
      json(res, 200, createCommand(
        decodeURIComponent(commandCreateMatch[1]),
        decodeURIComponent(commandCreateMatch[2]),
        await readBody(req)
      ));
      return;
    }
    const purge = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/purge$/);
    if (purge && method === "POST") {
      const nodeId = decodeURIComponent(purge[1]);
      const roomId = decodeURIComponent(purge[2]);
      const input = parseJson(await readBody(req));
      if (input.confirm !== roomId) throw new HttpError(400, "Confirm the room id before deleting its stored copy.");
      if (getRoom(nodeId, roomId).sync_enabled === 1) throw new HttpError(409, "Disable room sync on its owning machine first.");
      db.exec("BEGIN");
      try {
        applyEvent(nodeId, { type: "room.delete", roomId });
        db.prepare("DELETE FROM commands WHERE node_id = ? AND room_id = ?").run(nodeId, roomId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      json(res, 200, { ok: true });
      return;
    }
    throw new HttpError(404, "Not found.");
  }
  if (url.pathname.startsWith("/v1/node/")) {
    const node = nodeFromRequest(req);
    if (url.pathname === "/v1/node/heartbeat" && method === "POST") {
      const body = parseJson(await readBody(req));
      if (typeof body.version === "string" && body.version.length <= 40) {
        db.prepare("UPDATE nodes SET version = ? WHERE id = ?").run(body.version, node.id);
      }
      json(res, 200, { ok: true, now: Date.now(), protocolVersion: REMOTE_PROTOCOL_VERSION });
      return;
    }
    if (url.pathname === "/v1/node/sync" && method === "POST") {
      json(res, 200, await syncBatch(node, await readBody(req)));
      return;
    }
    if (url.pathname === "/v1/node/commands" && method === "GET") {
      json(res, 200, await pollCommands(node, url));
      return;
    }
    const ackMatch = url.pathname.match(/^\/v1\/node\/commands\/([^/]+)\/ack$/);
    if (ackMatch && method === "POST") {
      json(res, 200, ackCommand(node, decodeURIComponent(ackMatch[1]), await readBody(req)));
      return;
    }
    const resultMatch = url.pathname.match(/^\/v1\/node\/commands\/([^/]+)\/result$/);
    if (resultMatch && method === "POST") {
      json(res, 200, finishCommand(node, decodeURIComponent(resultMatch[1]), await readBody(req)));
      return;
    }
    throw new HttpError(404, "Not found.");
  }
  throw new HttpError(404, "Not found.");
}
var handleRequest = (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (origin.startsWith("https:")) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  route(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.warn("Agent Rooms Hub: request failed:", error);
    json(res, status, {
      error: message,
      ...error instanceof HttpError && error.details ? error.details : {}
    });
  });
};
var server = origin.startsWith("https:") ? https.createServer({ ...tlsMaterial, minVersion: "TLSv1.2" }, handleRequest) : http.createServer(handleRequest);
server.headersTimeout = 15e3;
server.requestTimeout = 3e4;
server.listen(port, normalizedHost, () => {
  console.log(`Agent Rooms Hub ${HUB_VERSION} on ${origin} (data: ${dataDir}; allowed: ${allowedRanges.length} source ranges)`);
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    try {
      db.close();
    } finally {
      process.exit(0);
    }
  });
}
