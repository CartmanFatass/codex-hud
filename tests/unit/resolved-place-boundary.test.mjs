import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Ticket 1: fence role definition and harness config ingress. Receipt and draft DTOs
// remain compatibility surfaces until the launch and writer slices migrate them.
const migrated = /\/src\/(roles\/(roster|role-control|harness-switches|exhausted|concurrency)\.ts|collectors\/project-board\.ts|mcp\/(dispatch\/places|mcp\/operations)\.ts)$/;
const internal = '/src/roles/resolved-place/';
const roleFields = new Set(['run', 'presets', 'active_preset', 'hidden_presets', 'model']);
const name = (node) => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
const access = node => ts.isPropertyAccessExpression(node) ? name(node.name)
  : ts.isElementAccessExpression(node) ? name(node.argumentExpression) : undefined;

function violations(program, files = program.getSourceFiles()) {
  const checker = program.getTypeChecker(), errors = [];
  for (const file of files) {
    const path = file.fileName;
    if (file.isDeclarationFile || path.includes('/node_modules/') || path.includes(internal)) continue;
    const report = (node, reason) => errors.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${reason}`);
    const rawAliases = new Set();
    const raw = node => {
      if (!node) return false;
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return raw(node.expression);
      if (ts.isIdentifier(node)) return rawAliases.has(checker.getSymbolAtLocation(node));
      if (ts.isCallExpression(node)) {
        const fn = access(node.expression) ?? name(node.expression);
        const args = node.arguments.map(arg => arg.getText(file)).join(' ');
        return fn === 'parse' && /\b(?:role|harness)\w*(?:text|json|bytes|body)\b/i.test(args) ||
          /^(?:read.*|json|safe)$/.test(fn ?? '') && /['"`](?:[^'"`]*\/)?(?:harnesses\.json|roles(?:\/[^'"`]+)?)['"`]/.test(args);
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return raw(node.expression);
      return false;
    };
    const visit = node => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const spec = name(node.moduleSpecifier);
        if (/resolved-place\/(?!index(?:\.js)?$)/.test(spec ?? '')) report(node, 'private resolved-place import');
      }
      if (ts.isVariableDeclaration(node) && raw(node.initializer)) {
        if (ts.isIdentifier(node.name)) rawAliases.add(checker.getSymbolAtLocation(node.name));
        if (ts.isObjectBindingPattern(node.name)) for (const binding of node.name.elements) {
          if (roleFields.has(name(binding.propertyName ?? binding.name))) report(binding, 'raw role or harness field');
          if (ts.isIdentifier(binding.name)) rawAliases.add(checker.getSymbolAtLocation(binding.name));
        }
      }
      const field = access(node);
      if (field && roleFields.has(field) && raw(node.expression)) report(node, 'raw role or harness field');
      if (migrated.test(path)) {
        if (ts.isCallExpression(node) && (raw(node) || /^(canonicalPiModel|placeDetails|harnessesSourceFor)$/.test(access(node.expression) ?? name(node.expression) ?? '')))
          report(node, 'placement ingress or retired constructor outside resolved-place');
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && name(node.left) === 'pi:' ||
            ts.isTemplateExpression(node) && node.head.text === 'pi:') report(node, 'Pi key constructed outside resolved-place');
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return errors;
}

test('resolved-place owns roster ingress and its private modules', () => {
  const roots = ['src', 'scripts', 'bin', 'integrations'].flatMap(dir => readdirSync(dir, { recursive: true })
    .filter(file => /\.(?:ts|js|mjs)$/.test(file)).map(file => `${process.cwd()}/${dir}/${file}`));
  assert.deepEqual(violations(ts.createProgram(roots, { allowJs: true, noResolve: true })), []);
});

test('boundary controls distinguish raw aliases and key construction from typed display facts', () => {
  const path = '/fixture/src/roles/role-control.ts';
  const fixture = `
    declare const roleText: string;
    declare const read: (path: string) => unknown;
    declare const provider: string;
    const a = JSON.parse(roleText).run[0]['model'];
    const record = JSON.parse(roleText); const alias = record as object;
    const { hidden_presets: hidden } = alias;
    const harnesses = read('harnesses.json') as Record<string, {model: string}>;
    const rejected = harnesses.pi.model;
    const key = 'pi:' + provider;
    interface PlaceFact { model: string }
    declare const view: PlaceFact;
    declare const ctx: { model: { provider: string } };
    view.model.includes('pi:'); ctx.model.provider;
  `;
  const options = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = file => file === path ? ts.createSourceFile(path, fixture, ts.ScriptTarget.ESNext, true) : undefined;
  const results = violations(ts.createProgram([path], options, host));
  assert.deepEqual(new Set(results.map(line => Number(line.split(':')[1]))), new Set([5, 6, 7, 8, 9, 10]));
});
