// Test-only Node preload used by scripts/test-service.mjs to inject bounded
// filesystem faults into a spawned service child. It is never loaded by the
// service itself: only the test harness passes `--import` together with an
// OPENCHAMBER_TEST_FAULTS spec, and every fault is gated by a fixture file.
import { appendFileSync, existsSync, promises as fsp } from 'node:fs';

const rawSpec = process.env.OPENCHAMBER_TEST_FAULTS;
if (rawSpec) {
  const spec = JSON.parse(rawSpec);
  const rules = Array.isArray(spec.rules) ? spec.rules : [];
  const logFile = typeof spec.logFile === 'string' ? spec.logFile : '';
  const gateFile = typeof spec.gateFile === 'string' ? spec.gateFile : '';

  const appendLog = (entry) => {
    if (!logFile) return;
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8');
  };
  const gateOpen = () => !gateFile || existsSync(gateFile);
  const matchesPattern = (value, rule, substringField, regexField) => {
    if (typeof rule[substringField] === 'string' && !value.includes(rule[substringField])) return false;
    if (typeof rule[regexField] === 'string' && !new RegExp(rule[regexField]).test(value)) return false;
    return true;
  };
  const matchesRule = (rule, op, args) => {
    if (!rule || rule.op !== op) return false;
    if (op === 'rename') {
      const from = String(args[0]);
      const to = String(args[1]);
      return matchesPattern(from, rule, 'fromIncludes', 'fromRegex')
        && matchesPattern(to, rule, 'toIncludes', 'toRegex')
        && matchesPattern(`${from} -> ${to}`, rule, 'pathIncludes', 'pathRegex');
    }
    return matchesPattern(String(args[0]), rule, 'pathIncludes', 'pathRegex');
  };

  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    rule._matched = 0;
    rule._failed = 0;
  }

  const install = (op) => {
    const original = fsp[op].bind(fsp);
    fsp[op] = async function injectedFault(...args) {
      if (gateOpen()) {
        for (const rule of rules) {
          if (!matchesRule(rule, op, args)) continue;
          rule._matched += 1;
          const target = op === 'rename'
            ? { from: String(args[0]), to: String(args[1]) }
            : { path: String(args[0]) };
          const skip = Number.isInteger(rule.skip) && rule.skip > 0 ? rule.skip : 0;
          if (rule._matched <= skip) {
            appendLog({ rule: rule.id ?? null, op, action: 'skipped', match: rule._matched, ...target });
            continue;
          }
          const times = Number.isInteger(rule.times) && rule.times >= 0 ? rule.times : 1;
          if (rule._failed >= times) continue;
          rule._failed += 1;
          appendLog({ rule: rule.id ?? null, op, action: 'applied', match: rule._matched, ...target });
          const error = new Error(
            typeof rule.message === 'string' ? rule.message : `injected ${op} fault (${rule.id ?? 'unnamed'})`,
          );
          error.code = typeof rule.code === 'string' ? rule.code : 'EIO';
          throw error;
        }
      }
      return original(...args);
    };
  };

  install('rename');
  install('unlink');
  install('rm');
}
