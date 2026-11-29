import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const internal = '/src/roles/resolved-place/';
const roleFields = /^(?:run|presets|harness|model|thinking|pi_role|pi_args|skills|split|agent|args|tool|provider|effort|kind|lens|mcp|tps|ui_ext)$/;
const jobFields = /^(?:place|place_key|placement|placement_error|reserved_place|queued_seat|model|model_source|thinking|thinking_source|thinking_pick|pi_args|skills|split|lens|mcp|tps|ui_ext|cli|bro|jev|used_place|attempts)$/;
const retired = /^(?:canonicalPiModel|placeDetails|harnessesSourceFor|readRoleJson|editableRun)$/;
const textOrigin = { 'job text': /^(?:job|receipt)\w*(?:text|json|bytes|body)$/i, 'role text': /^(?:role|harness)\w*(?:text|json|bytes|body)$/i };
const receiptProjections = new Map([['jobDiagnostics', 0], ['checkBinding', 1], ['declaredFlakeReport', 1], ['piReportSettlement', 1]]);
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
      const rhs = decl && ts.isVariableDeclaration(decl) && unwrap(decl.initializer);
      return (rhs && (name(rhs) || access(rhs)) ? callee(rhs, seen) : undefined) ?? access(node) ?? name(node);
    }
    // Trace local origins rather than trusting a cast to Job/Role or the spelling of a receiver.
    function origin(input, kind, seen = new Set()) {
      const node = unwrap(input);
      if (!node || seen.has(node)) return false;
      seen.add(node);
      const has = next => origin(next, kind, seen);
      const field = access(node), literal = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? node.text : '';
      if (kind === 'receipt path' && /(?:^|\/)job\.json$/.test(literal)) return true;
      if (kind === 'role path' && /(?:^|\/)(?:roles(?:\/[^/]*(?:\.json)?)?|harnesses\.json)$/.test(literal)) return true;
      if (kind === 'Pi prefix' && literal === 'pi:') return true;
      if (ts.isIdentifier(node)) {
        const decl = declaration(node);
        if (decl && ts.isVariableDeclaration(decl) && has(decl.initializer)) return true;
        if (decl && ts.isBindingElement(decl) && has(bindingSource(decl))) return true;
        if (assignments.get(symbol(node))?.some(has)) return true;
        if (kind === 'model') return /^(?:provider(?:Id|Key)?|model(?:Id|Name|Arg|Argument)?)$/i.test(node.text);
        return textOrigin[kind]?.test(node.text);
      }
      if (kind === 'model' && /^(?:provider|model|model_id)$/.test(field ?? '')) return true;
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        return kind.endsWith('path') && has(declaration(node.name ?? node.argumentExpression)?.initializer) || has(node.expression);
      if (ts.isObjectLiteralExpression(node)) return node.properties.some(p => ts.isSpreadAssignment(p) && has(p.expression));
      if (ts.isConditionalExpression(node)) return has(node.whenTrue) || has(node.whenFalse);
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.PlusToken]
        .includes(node.operatorToken.kind)) return has(node.left) || has(node.right);
      if (ts.isTemplateExpression(node)) return kind.endsWith('path') &&
        [node.head, ...node.templateSpans.flatMap(span => [span.expression, span.literal])].some(has);
      if (!ts.isCallExpression(node)) return false;
      const fn = callee(node.expression) ?? '';
      if (kind.endsWith('path')) return /^(?:join|resolve|path|basename|harnessSwitchFile)$/.test(fn) && node.arguments.some(has);
      if (kind === 'Pi prefix' || kind === 'model') return false;
      // These decoded readers dispatch by filename. A cast to their return type is not an exemption.
      const reader = declaration(node.expression.name ?? node.expression.argumentExpression ?? node.expression);
      const readerFile = reader?.getSourceFile().fileName ?? '';
      if (kind.startsWith('job') && (fn === 'readJson' && readerFile.endsWith('/src/roles/job-index-cache.ts') ||
          /^(?:readJson|readJsonEntry)$/.test(fn) && readerFile.endsWith('/src/runtime/watch-runtime.ts') ||
          fn === 'readJson' && readerFile.endsWith('/src/mcp/council-settle.ts'))) return false;
      const pathKind = kind.startsWith('job') ? 'receipt path' : 'role path';
      if (/^(?:read.*|json|safe|objectFile|get)$/.test(fn) && node.arguments.some(arg => origin(arg, pathKind))) return true;
      if (/^(?:parse|parseColdJson)$/.test(fn)) return node.arguments.some(arg => origin(arg, `${kind} text`));
      return /^(?:assign|toString|asRecord|record)$/.test(fn) && (has(node.expression.expression) || node.arguments.some(has));
    }
    function bindingSource(node) {
      const declaration = node.parent.parent;
      return ts.isBindingElement(declaration) ? bindingSource(declaration) : declaration.initializer;
    }
    const checkField = (node, field, receiver) => {
      if (field === 'raw' || field === 'active_preset' || field === 'hidden_presets') {
        if (field !== 'raw' || origin(receiver, 'role') || /^(?:saved|draft|place)$/.test(name(unwrap(receiver)) ?? ''))
          report(node, `private role field ${field}`);
      }
      if (roleFields.test(field) && origin(receiver, 'role')) report(node, `raw role or harness field ${field}`);
      if (jobFields.test(field) && origin(receiver, 'job')) report(node, `raw receipt placement field ${field}`);
    };
    const visit = node => {
      const spec = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier ||
        ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || name(node.expression) === 'require') && node.arguments[0];
      if (/resolved-place\/(?!index(?:\.js)?$)/.test(name(spec) ?? '')) report(node, 'private resolved-place import');
      const field = access(node);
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
        if (!path.endsWith('/src/models/pi-identity.ts') && origin(node.expression.expression, 'model') &&
            (/^(?:split|indexOf|lastIndexOf|search|match)$/.test(fn) && /^['"`\/]\W*\//.test(node.arguments[0]?.getText(file) ?? '') ||
              fn === 'toLowerCase' && /provider/i.test(node.expression.expression.getText(file))))
          report(node, 'Pi model or provider parsed outside the identity kernel');
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return errors;
}

const options = { allowJs: true, module: ts.ModuleKind.NodeNext, skipLibCheck: true };
test('resolved-place owns role, receipt and provider-key ingress across production', () => {
  const roots = ['src', 'scripts', 'bin', 'install.d', 'integrations', 'packages'].flatMap(dir => readdirSync(dir, { recursive: true })
    .filter(file => /\.(?:[cm]?[tj]s)$/.test(file) && !/(^|\/)(?:dist|tests|node_modules)\//.test(file) && !/\.test\./.test(file))
    .map(file => `${process.cwd()}/${dir}/${file}`));
  const program = ts.createProgram(roots, options);
  assert.deepEqual(violations(program, roots.map(path => program.getSourceFile(path))), []);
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
    '4: raw role or harness field model', '4: raw role or harness field run', '6: private role field hidden_presets',
    '8: raw role or harness field model', '10: Pi key constructed outside resolved-place', '10: raw receipt placement field place',
    '11: raw receipt placement field place', '12: Pi model or provider parsed outside the identity kernel',
    '14: raw receipt placement field model', '15: raw role or harness field run', '15: raw role or harness field pi_role',
    '16: Pi key constructed outside resolved-place', '18: raw receipt passed to placement consumer',
    '24: raw receipt placement field place',
  ]);
});
