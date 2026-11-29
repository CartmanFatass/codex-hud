import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const internal = '/src/roles/resolved-place/';
const roleFields = /^(?:run|presets|harness|model|thinking|pi_role|pi_args|skills|split|agent|args|tool|provider|effort|kind|lens|mcp|tps|ui_ext)$/;
const jobFields = /^(?:place|place_key|placement|placement_error|reserved_place|queued_seat|create_options|harness|model|model_source|thinking|thinking_source|thinking_pick|pi_role|pi_args|skills|split|lens|mcp|tps|ui_ext|agent|cli|bro|jev|used_place|attempts)$/;
const retired = /^(?:canonicalPiModel|placeDetails|harnessesSourceFor|readRoleJson|editableRun)$/;
const textOrigin = { 'job text': /^(?:job|receipt)\w*(?:text|json|bytes|body)$/i, 'role text': /^(?:role|harness)\w*(?:text|json|bytes|body)$/i };
const receiptProjections = new Map([['jobDiagnostics', 0], ['checkBinding', 1], ['declaredFlakeReport', 1], ['piReportSettlement', 1],
  ['attemptPoolInput', 0], ['receiptLabel', 0], ['legacyPiConflict', 0], ['recordFailureExhaustion', 1], ['poolLimit', 2],
  ['archiveJob', 3], ['projectJobFacts', 3]]);
const roleTypes = new Set(['Role', 'RolePlace', 'HarnessDefault']);
const receiptTypes = new Set(['Job', 'Attempt']);
const resolveSymbol = (checker, s) => s?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
const sharedIdentitySites = {
  'roles/resolved-place/index.ts': { splitPiModel: 'models/pi-identity.ts', modelIdentity: 'roles/resolved-place/identity.ts' },
  'roles/role-control.ts': { piProviderSwitch: 'roles/resolved-place/identity.ts' },
  'roles/resolved-place/harness-switches.ts': { piProviderSwitch: 'roles/resolved-place/identity.ts' },
  'roles/exhausted.ts': { quotaKey: 'roles/resolved-place/identity.ts' },
  'roles/concurrency.ts': { attemptPoolInput: 'roles/resolved-place/attempt.ts', classifyPool: 'roles/resolved-place/pool.ts' },
  'harness/pi/worker/role-runtime.ts': { matchesPiModel: 'models/pi-identity.ts' },
  'render/model-input.ts': { piModelKey: 'models/pi-identity.ts', piProviderKey: 'models/pi-identity.ts' },
};
// File-dispatch transports that already delegate job.json to the codec. This is a list of declarations,
// not a waiver for readers or placement operations elsewhere in their files.
const decodedTransports = {
  'roles/job-index-cache.ts': ['readJson'], 'runtime/watch-runtime.ts': ['readJson', 'readJsonEntry'], 'mcp/council-settle.ts': ['readJson'],
};
const name = node => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
const access = node => ts.isPropertyAccessExpression(node) ? name(node.name)
  : ts.isElementAccessExpression(node) ? name(node.argumentExpression) : undefined;
const unwrap = node => node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
  ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) ? unwrap(node.expression) : node;

function violations(program, files = program.getSourceFiles()) {
  const checker = program.getTypeChecker(), errors = [];
  for (const file of files) {
    const path = file.fileName;
    if (file.isDeclarationFile || path.includes('/node_modules/') || path.includes(internal)) continue;
    const report = (node, reason) => errors.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${reason}`);
    const symbol = node => checker.getSymbolAtLocation(node);
    const declaration = node => symbol(node)?.valueDeclaration ?? symbol(node)?.declarations?.[0];
    const resolved = s => resolveSymbol(checker, s);
    const keyText = node => {
      if (!node) return;
      if (ts.isStringLiteralLike(node)) return node.text;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = keyText(node.left), right = keyText(node.right);
        if (left !== undefined && right !== undefined) return left + right;
      }
      const type = checker.getTypeAtLocation(node);
      return type.isStringLiteral() ? type.value : undefined;
    };
    const member = node => ts.isElementAccessExpression(node) ? keyText(node.argumentExpression) : access(node);
    const sourceOf = (node, seen = new Set()) => {
      node = unwrap(node);
      if (!node || seen.has(node)) return;
      seen.add(node);
      const s = resolved(symbol(node.name ?? node) ?? symbol(node.argumentExpression));
      const decl = s?.valueDeclaration ?? s?.declarations?.[0];
      return decl && ts.isVariableDeclaration(decl) && decl.initializer &&
        (ts.isIdentifier(decl.initializer) || member(decl.initializer)) ? sourceOf(decl.initializer, seen) : decl;
    };
    const domainType = (node, kind, seen = new Set()) => {
      if (!node || seen.has(node)) return false;
      seen.add(node);
      const wanted = kind === 'job' ? receiptTypes : roleTypes;
      const target = resolved(symbol(node.typeName ?? node.expression ?? node));
      if (wanted.has(target?.name) && target.declarations?.some(d =>
        /\/src\/(?:mcp\/job-contracts|roles\/(?:resolved-place\/(?:index|attempt)|exhausted))\.ts$/.test(d.getSourceFile().fileName))) return true;
      const alias = target?.declarations?.find(ts.isTypeAliasDeclaration);
      return !!(alias && domainType(alias.type, kind, seen) || ts.isTypeNode(node) && ts.forEachChild(node, n => domainType(n, kind, seen)));
    };
    const assignments = new Map();
    function collect(node) {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        const key = symbol(node.left);
        if (key) assignments.set(key, [...(assignments.get(key) ?? []), node.right]);
      }
      ts.forEachChild(node, collect);
    }
    collect(file);
    function callee(node, seen = new Set()) {
      if (seen.has(node)) return;
      seen.add(node);
      const decl = ts.isIdentifier(node) && declaration(node);
      if (decl && ts.isImportSpecifier(decl)) return name(decl.propertyName ?? decl.name);
      if (decl && ts.isBindingElement(decl)) return name(decl.propertyName ?? decl.name);
      const rhs = decl && ts.isVariableDeclaration(decl) && unwrap(decl.initializer);
      return (rhs && (name(rhs) || member(rhs)) ? callee(rhs, seen) : undefined) ?? member(node) ?? name(node);
    }
    // Trace local origins and ordinary reader wrappers rather than trusting a cast to Job/Role.
    function origin(input, kind, seen = new Set(), bindings = new Map(), depth = 0) {
      const node = unwrap(input);
      if (!node || seen.has(node)) return false;
      seen.add(node);
      const trace = (next, nextKind) => origin(next, nextKind, new Set(), bindings, depth);
      const has = next => origin(next, kind, seen, bindings, depth);
      const field = member(node), literal = kind.endsWith('path') || kind === 'Pi prefix' ? keyText(node) ?? '' : '';
      if (kind === 'job' || kind === 'role') for (let cast = input; cast !== node; cast = cast.expression) {
        if (cast.type && domainType(cast.type, kind) && trace(node, 'parsed')) return true;
      }
      if (kind === 'receipt path' && /(?:^|\/)job\.json$/.test(literal)) return true;
      if (kind === 'role path' && /(?:^|\/)(?:roles(?:\/[^/]*)?|harnesses\.json)$/.test(literal)) return true;
      if (kind === 'Pi prefix' && literal === 'pi:') return true;
      if (ts.isIdentifier(node)) {
        const decl = declaration(node);
        if (bindings.has(decl)) return has(bindings.get(decl));
        if (decl && ts.isVariableDeclaration(decl) && (has(decl.initializer) ||
          (kind === 'job' || kind === 'role') && domainType(decl.type, kind) && trace(decl.initializer, 'parsed'))) return true;
        if (decl && ts.isBindingElement(decl) && (has(bindingSource(decl)) ||
          /^(?:provider|model)$/.test(name(decl.propertyName ?? decl.name) ?? '') &&
          (kind === 'model' || kind === 'provider' && name(decl.propertyName ?? decl.name) === 'provider'))) return true;
        if (assignments.get(symbol(node))?.some(has)) return true;
        if (kind === 'provider') return /^(?:provider(?:Id|Key)?)$/i.test(node.text);
        if (kind === 'model') return /^(?:provider(?:Id|Key)?|model(?:Id|Name|Arg|Argument)?)$/i.test(node.text);
        return textOrigin[kind]?.test(node.text);
      }
      if (kind === 'model' && /^(?:provider|model|model_id)$/.test(field ?? '') || kind === 'provider' && field === 'provider') return true;
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        return kind.endsWith('path') && has(declaration(node.name ?? node.argumentExpression)?.initializer) || has(node.expression);
      if (ts.isObjectLiteralExpression(node)) return node.properties.some(p => (ts.isSpreadAssignment(p) || ts.isShorthandPropertyAssignment(p))
        && has(ts.isSpreadAssignment(p) ? p.expression : p.name));
      if (ts.isConditionalExpression(node)) return has(node.whenTrue) || has(node.whenFalse);
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.PlusToken]
        .includes(node.operatorToken.kind)) return has(node.left) || has(node.right);
      if (ts.isTemplateExpression(node)) return kind.endsWith('path') &&
        [node.head, ...node.templateSpans.flatMap(span => [span.expression, span.literal])].some(has);
      if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
      const fn = callee(node.expression) ?? '', args = node.arguments ?? [];
      if (kind.endsWith('path')) return /^(?:join|resolve|path|basename|URL)$/.test(fn) && args.some(has) ||
        kind === 'role path' && fn === 'harnessSwitchFile';
      if (kind === 'Pi prefix') return false;
      if (kind === 'model' || kind === 'provider') return /^(?:trim|toString|at)$/.test(fn) && has(node.expression.expression);
      const reader = sourceOf(node.expression);
      const readerFile = reader?.getSourceFile().fileName ?? '';
      if (fn === 'decodeJobPlacement' && readerFile.endsWith(`${internal}attempt.ts`)) return false;
      if (kind.startsWith('job') && Object.entries(decodedTransports).some(([file, names]) =>
        readerFile.endsWith(`/src/${file}`) && names.includes(fn))) return false;
      const parse = /^(?:parse|parseColdJson)$/.test(fn);
      const readerCall = /^(?:read.*|json|safe|objectFile|get)$/.test(fn);
      if (kind === 'parsed' && (parse || readerCall && /Json/i.test(fn))) return true;
      const pathKind = kind.startsWith('job') ? 'receipt path' : 'role path';
      if (readerCall && args.some(arg => trace(arg, pathKind))) return true;
      if (parse && args.some(arg => has(arg) || trace(arg, `${kind} text`))) return true;
      if (/^(?:assign|toString|asRecord|record|structuredClone|from|freeze|decodeJobPlacement)$/.test(fn) &&
          (has(node.expression.expression) || args.some(has))) return true;
      if (depth >= 2 || !/^(?:load|read|parse)/.test(fn) || readerFile.includes('/node_modules/') || readerFile.includes(internal)) return false;
      const callable = reader && (ts.isVariableDeclaration(reader) ? unwrap(reader.initializer) : reader);
      if (!callable?.body || !callable.parameters) return false;
      const bound = new Map(bindings);
      callable.parameters.forEach((param, i) => { if (args[i]) bound.set(param, args[i]); });
      const flows = value => origin(value, kind, new Set(seen), bound, depth + 1);
      function returns(n) {
        if (ts.isReturnStatement(n)) return flows(n.expression);
        if (!ts.isFunctionLike(n)) return ts.forEachChild(n, returns);
      }
      return ts.isBlock(callable.body) ? returns(callable.body) : flows(callable.body);
    }
    function bindingSource(node) {
      const declaration = node.parent.parent;
      return ts.isBindingElement(declaration) ? bindingSource(declaration) : declaration.initializer;
    }
    const checkField = (node, field, receiver) => {
      const draft = field === 'raw' && receiver && checker.getTypeAtLocation(receiver).getSymbol();
      if (field === 'active_preset' || field === 'hidden_presets' || field === 'raw' && (
        origin(receiver, 'role') || /^(?:saved|draft|place)$/.test(name(unwrap(receiver)) ?? '') ||
        draft?.name === 'DraftPlace' && draft.declarations?.some(d => d.getSourceFile().fileName.endsWith('/src/roles/role-control.ts'))))
        report(node, `private role field ${field}`);
      if (roleFields.test(field) && origin(receiver, 'role')) report(node, `raw role or harness field ${field}`);
      if (jobFields.test(field) && origin(receiver, 'job')) report(node, `raw receipt placement field ${field}`);
    };
    const visit = node => {
      const spec = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier ||
        ts.isExternalModuleReference(node) && node.expression ||
        ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || name(node.expression) === 'require') && node.arguments[0];
      // Resolve relative paths too (e.g. './attempt.js' from the sibling domain directory), and inspect import types.
      const typeSpec = ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && node.argument.literal;
      const imported = name(spec || typeSpec);
      const target = imported && resolve(dirname(path), imported);
      if (target?.includes(internal) && !/\/resolved-place\/(?:index(?:\.[jt]s)?)?$/.test(target))
        report(node, 'private resolved-place import');
      const field = member(node);
      if (field !== undefined && !(field === 'split' && ts.isCallExpression(node.parent) && node.parent.expression === node))
        checkField(node, field, node.expression);
      if (ts.isBindingElement(node)) checkField(node, name(node.propertyName ?? node.name) ?? '', bindingSource(node));
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && origin(node.left, 'Pi prefix') ||
          ts.isTemplateExpression(node) && (node.head.text === 'pi:' || !node.head.text && origin(node.templateSpans[0]?.expression, 'Pi prefix')))
        report(node, 'Pi key constructed outside resolved-place');
      if (ts.isCallExpression(node)) {
        const fn = callee(node.expression) ?? '';
        if (retired.test(fn)) report(node, 'private or retired placement helper');
        if (origin(node.arguments[receiptProjections.get(fn)], 'job')) report(node, 'raw receipt passed to placement consumer');
        if (/^(?:parse|parseColdJson|readJson\w*|json|objectFile)$/.test(fn) && origin(node, 'role'))
          report(node, 'role JSON ingress outside resolved-place');
        if (!path.endsWith('/src/models/pi-identity.ts') && (
          /^(?:split|indexOf|lastIndexOf|search|match)$/.test(fn) && origin(node.expression.expression, 'model') &&
            (keyText(node.arguments[0]) === '/' || /^\/\W*\//.test(node.arguments[0]?.getText(file) ?? '')) ||
          fn === 'toLowerCase' && origin(node.expression.expression, 'provider')))
          report(node, 'Pi model or provider parsed outside the identity kernel');
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return errors;
}

const options = { allowJs: true, allowNonTsExtensions: true, module: ts.ModuleKind.NodeNext, skipLibCheck: true };
const productionRoots = () => ['src', 'scripts', 'bin', 'install.d', 'integrations', 'packages'].flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => resolve(entry.parentPath, entry.name))
    .filter(file => !/(^|\/)(?:dist|tests|node_modules)\//.test(file) && !/\.test\./.test(file))
    .filter(file => /\.(?:[cm]?[tj]s|[tj]sx)$/.test(file) || !/\./.test(file.split('/').at(-1)) &&
      /^#![^\n]*\bnode\b/.test(readFileSync(file, 'utf8'))));

test('resolved-place owns role, receipt and provider-key ingress across production', () => {
  const roots = productionRoots();
  const program = ts.createProgram(roots, options);
  assert.deepEqual(violations(program, roots.map(path => program.getSourceFile(path))), []);
  const checker = program.getTypeChecker();
  for (const [path, expected] of Object.entries(sharedIdentitySites)) {
    const file = program.getSourceFile(resolve('src', path)), used = new Set();
    const visit = node => {
      if (ts.isIdentifier(node) && !ts.isImportSpecifier(node.parent)) {
        const symbol = resolveSymbol(checker, checker.getSymbolAtLocation(node));
        const owner = Object.hasOwn(expected, symbol?.name) && expected[symbol.name];
        if (owner && symbol.declarations?.some(d => d.getSourceFile().fileName === resolve('src', owner))) used.add(symbol.name);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    assert.deepEqual([...used].sort(), Object.keys(expected).sort(), `${path} must use the shared identity projections`);
  }
});

test('boundary controls distinguish raw aliases and key construction from typed display and native facts', () => {
  const path = '/fixture/src/worker/outside-original-fence.ts';
  const fixture = `
    declare const roleText: string, jobText: string, provider: string;
    declare const read: (path: string) => unknown;
    JSON.parse(roleText).run[0]['model'];
    const record = JSON.parse(roleText); const alias = record as object;
    const { hidden_presets: hidden } = alias;
    const harnesses = read('harnesses.json') as Record<string, {model: string}>;
    harnesses.pi.model;
    const parsed = JSON.parse(jobText); const receipt = parsed as {place: {pi_role: string}};
    const key = 'pi:' + receipt.place.pi_role;
    const {place: {pi_role: profile}} = receipt;
    const model = profile; model.split('/')[0];
    const file = 'job.json'; const meta = read(file) as {role: string}; meta.role;
    let other; other = read(file); other['model'];
    const {run: places} = read('roles/owner.json'); places[0].pi_role;
    const prefix = 'pi:'; const secondKey = \`\${prefix}\${provider}\`;
    declare function checkBinding(dir: string, receipt: unknown): void;
    checkBinding('.', read(file));
    interface PlaceView { model: string }
    declare const view: PlaceView, ctx: { model: { provider: string } };
    view.model.includes('pi:'); ctx.model.provider;
    declare function decodeJobPlacement(raw: unknown): { place: { pi_role: string } };
    decodeJobPlacement(read(file)).place.pi_role;
    const parse = JSON.parse; parse(jobText).place.pi_role;
  `;
  const opts = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(opts);
  host.getSourceFile = file => file === path ? ts.createSourceFile(path, fixture, ts.ScriptTarget.ESNext, true) : undefined;
  const results = violations(ts.createProgram([path], opts, host)).map(line => line.slice(path.length + 1));
  assert.deepEqual(results, [
    '4: raw role or harness field model', '4: raw role or harness field run', '4: role JSON ingress outside resolved-place',
    '5: role JSON ingress outside resolved-place', '6: private role field hidden_presets',
    '8: raw role or harness field model', '10: Pi key constructed outside resolved-place',
    '10: raw receipt placement field pi_role', '10: raw receipt placement field place', '11: raw receipt placement field place',
    '11: raw receipt placement field pi_role', '12: Pi model or provider parsed outside the identity kernel',
    '14: raw receipt placement field model', '15: raw role or harness field run', '15: raw role or harness field pi_role',
    '16: Pi key constructed outside resolved-place', '18: raw receipt passed to placement consumer',
    '23: raw receipt placement field pi_role', '23: raw receipt placement field place',
    '24: raw receipt placement field pi_role', '24: raw receipt placement field place',
  ]);
});

test('the production checker rejects a new executable reader even behind real imports and casts', () => {
  const path = resolve('scripts/resolved-place-guard-mutation.mts');
  const fixture = `import { readFileSync as loadBytes, readFileSync } from 'node:fs';
import { decodeJobPlacement as decode } from '../src/roles/resolved-place/index.js';
import type { Job as Receipt } from '../src/mcp/job-contracts.js';
import type { DraftPlace, PlaceFact as PlaceView } from '../src/roles/role-control.js';
export type Escape = typeof import('../src/roles/resolved-place/attempt.js');
const read = (path: string) => JSON.parse(loadBytes(path, 'utf8'));
const path = 'job' + '.json';
const key = 'place';
const readReceipt = () => read(path) as Receipt;
readReceipt()[key]?.pi_role;
const { provider: account } = { provider: 'Lab' };
account.toLowerCase();
const model = read(new URL('../roles/owner.json', import.meta.url).pathname).run[0].model;
const slash = '/'; model.split(slash)[0];
type ReceiptFields = Partial<Receipt>; const typed = (text: string) => (JSON.parse(text) as ReceiptFields).model;
const good = decode(read(path) as Receipt); good.place?.pi_role;
declare const view: PlaceView, ctx: { model: { provider: string, id: string } };
view.model?.includes('/'); ctx.model.provider;
readFileSync('roles/owner.json'); // Raw bytes may be transported without interpreting them.
declare const editing: DraftPlace; const alias = editing; alias['raw'];
`;
  const host = ts.createCompilerHost(options), load = host.getSourceFile.bind(host);
  host.getSourceFile = (file, ...args) => file === path ? ts.createSourceFile(file, fixture, args[0], true) : load(file, ...args);
  const program = ts.createProgram([path], options, host);
  assert.deepEqual(violations(program, [program.getSourceFile(path)]).map(line => line.slice(path.length + 1)), [
    '5: private resolved-place import', '10: raw receipt placement field pi_role', '10: raw receipt placement field place',
    '12: Pi model or provider parsed outside the identity kernel', '13: raw role or harness field model',
    '13: raw role or harness field run', '14: Pi model or provider parsed outside the identity kernel',
    '15: raw receipt placement field model', '20: private role field raw',
  ]);
});
