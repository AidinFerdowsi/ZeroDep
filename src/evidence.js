import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { projectFiles } from './worktree.js';
import { sections } from './project.js';

const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const configFile = /(?:^|\/)(?:[^/]*config[^/]*|\.[^/]*rc(?:\.[^/]+)?|[^/]+\.ya?ml)$/i;

export function binNames(node, name) {
  const bin = node?.package.bin;
  return Object.keys(typeof bin === 'string' ? { [name.split('/').at(-1)]: bin } : (bin ?? {}));
}

function visit(node, callback) {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}

function matches(text, name) {
  const escaped = name.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|[^\\w@./-]|node_modules/)' + escaped + '(?=$|/|[^\\w.-])').test(text);
}

function identifierSymbol(node, checker) {
  const parent = node.parent;
  if (ts.isExportSpecifier(parent)) return checker.getExportSpecifierLocalTargetSymbol(parent);
  if (ts.isShorthandPropertyAssignment(parent)) return checker.getShorthandAssignmentValueSymbol(parent);
  return checker.getSymbolAtLocation(node);
}

function indexIdentifiers(sf, checker) {
  const uses = new Map();
  visit(sf, (node) => {
    if (!ts.isIdentifier(node)) return;
    const symbol = identifierSymbol(node, checker);
    if (!symbol) return;
    if (!uses.has(symbol)) uses.set(symbol, []);
    uses.get(symbol).push(node);
  });
  return uses;
}

// Preserve each known prefix up to the first unknown part. Bound both cyclic constants
// and the number of combinations produced by nested conditional expressions.
function moduleSpecifiers(expression, checker, uses, isRequire) {
  const unknown = [{ text: '', complete: false }];
  const literal = (text) => [{ text, complete: true }];
  const maxChoices = 32;
  let remaining = 128;
  function append(left, right, join = false) {
    if (left.length * right.length > maxChoices) return unknown;
    return left.flatMap((part) => {
      if (!part.complete) return join ? unknown : [part];
      return right.map((suffix) => {
        if (!join) return { text: part.text + suffix.text, complete: suffix.complete };
        // A relative join can lose its leading "./" and become a bare package name.
        if (!suffix.complete && !part.text.startsWith('/')) return unknown[0];
        const segment = suffix.text.replaceAll('\\', '/');
        // Preserve the separator before an unknown name, especially after node_modules.
        const tail = !suffix.complete && !segment ? '/' : segment;
        return { text: path.posix.join(part.text, tail), complete: suffix.complete };
      });
    });
  }
  function stableDeclaration(id) {
    const symbol = checker.getSymbolAtLocation(id);
    const decl = symbol?.declarations?.[0];
    if (!decl || symbol.declarations?.length !== 1 || decl.getSourceFile() !== expression.getSourceFile())
      return;
    for (const ref of uses(symbol)) {
      if (ts.isAssignmentTarget(ref)) return;
      const access = ref.parent;
      if (
        (ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) &&
        access.expression === ref &&
        ts.isAssignmentTarget(access)
      )
        return;
    }
    return decl;
  }
  function isPathJoin(callee) {
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'join') return false;
    const owner = callee.expression;
    if (!ts.isIdentifier(owner)) return false;
    const decl = stableDeclaration(owner);
    if (!decl) return false;
    let source;
    if (ts.isImportClause(decl) || ts.isNamespaceImport(decl))
      source = ts.findAncestor(decl, ts.isImportDeclaration)?.moduleSpecifier;
    else if (ts.isVariableDeclaration(decl)) {
      const init = decl.initializer;
      if (init && ts.isCallExpression(init) && isRequire(init.expression)) source = init.arguments[0];
    }
    return source && ts.isStringLiteralLike(source) && ['node:path', 'path'].includes(source.text);
  }
  function parameterValues(param) {
    const fn = param.parent;
    if (!ts.isFunctionDeclaration(fn) || !fn.name || param.initializer || param.dotDotDotToken)
      return unknown;
    const position = fn.parameters.indexOf(param);
    const choices = [];
    if (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) choices.push(...unknown);
    for (const ref of uses(checker.getSymbolAtLocation(fn.name))) {
      if (ref === fn.name) continue;
      const call = ref.parent;
      // A callback, export or alias can introduce callers we cannot see.
      const direct =
        ts.isCallExpression(call) && call.expression === ref && !call.arguments.some(ts.isSpreadElement);
      choices.push(...(direct && call.arguments[position] ? resolve(call.arguments[position]) : unknown));
      if (choices.length > maxChoices) return unknown;
    }
    return choices.length ? choices : unknown;
  }
  function resolve(expr) {
    if (--remaining < 0) return unknown;
    if (ts.isStringLiteralLike(expr)) return literal(expr.text);
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isTypeAssertionExpression(expr)
    )
      return resolve(expr.expression);
    if (ts.isIdentifier(expr)) {
      // Only the absolute anchor matters. Never evaluate the project's loader.
      if (expr.text === '__dirname' && !checker.getSymbolAtLocation(expr)) return literal('/');
      const decl = stableDeclaration(expr);
      if (!decl) return unknown;
      if (ts.isVariableDeclaration(decl) && decl.initializer) return resolve(decl.initializer);
      if (ts.isParameter(decl)) return parameterValues(decl);
    }
    if (ts.isCallExpression(expr) && isPathJoin(expr.expression)) {
      const args = expr.arguments;
      if (!args.length || args.some(ts.isSpreadElement)) return unknown;
      let paths = literal('');
      for (const arg of args) paths = append(paths, resolve(arg), true);
      return paths;
    }
    if (ts.isConditionalExpression(expr)) {
      const choices = [...resolve(expr.whenTrue), ...resolve(expr.whenFalse)];
      return choices.length <= maxChoices ? choices : unknown;
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken)
      return append(resolve(expr.left), resolve(expr.right));
    if (ts.isTemplateExpression(expr)) {
      let choices = literal(expr.head.text);
      for (const span of expr.templateSpans) {
        choices = append(append(choices, resolve(span.expression)), literal(span.literal.text));
      }
      return choices;
    }
    return unknown;
  }
  return resolve(expression);
}

function isLocalBinding(declaration) {
  return (
    ts.isVariableDeclaration(declaration) ||
    ts.isParameter(declaration) ||
    ts.isFunctionDeclaration(declaration) ||
    ts.isBindingElement(declaration) ||
    ts.isImportSpecifier(declaration) ||
    ts.isImportClause(declaration) ||
    ts.isNamespaceImport(declaration) ||
    ts.isImportEqualsDeclaration(declaration)
  );
}

function isPublicValue(value) {
  const parent = value.parent;
  if (ts.isExportAssignment(parent) || ts.isExportSpecifier(parent)) return true;
  if (ts.isBinaryExpression(parent) && parent.right === value) {
    return /^(?:module\.exports(?:$|[.\[])|exports[.\[])/.test(parent.left.getText());
  }
  if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
    const statement = parent.parent.parent;
    return (
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    );
  }
  if (
    (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) &&
    ts.isObjectLiteralExpression(parent.parent)
  ) {
    return isPublicValue(parent.parent);
  }
  return false;
}

export function evidence(project, names, bins) {
  const results = new Map(names.map((name) => [name, { references: [], uncertainties: [] }]));
  const files = projectFiles(project.root);
  const source = files.filter((file) => sourceFile.test(file));
  const program = ts.createProgram(
    source.map((file) => path.join(project.root, file)),
    {
      allowJs: true,
      noResolve: true,
      noLib: true,
      types: [],
      jsx: ts.JsxEmit.Preserve
    }
  );
  const checker = program.getTypeChecker();
  const record = (name, file, line, kind, detail) =>
    results.get(name).references.push({ file, line, kind, detail });
  function scanText(file, line, text, kind, includeBins = false) {
    if (kind === 'configuration' && /^\s*(?:#|\/\/)/.test(text)) return;
    if (kind === 'npm script' && /^\s*(?:echo|printf)\s+[^$&|;<>\n`]*$/.test(text)) return;
    for (const name of names) {
      if (matches(text, name) || (includeBins && bins.get(name)?.some((bin) => matches(text, bin)))) {
        record(name, file, line, kind, text.trim().slice(0, 220));
      }
    }
  }
  const manifestText = fs.readFileSync(path.join(project.root, 'package.json'), 'utf8');
  const jsonSource = ts.parseJsonText('package.json', manifestText);
  const manifestObject = jsonSource.statements[0]?.expression;
  for (const field of manifestObject?.properties ?? []) {
    const key = field.name?.text;
    if (
      !key ||
      sections.includes(key) ||
      [
        'name',
        'version',
        'description',
        'keywords',
        'author',
        'repository',
        'homepage',
        'license',
        'bugs',
        'contributors'
      ].includes(key)
    )
      continue;
    visit(field.initializer, (node) => {
      if (!ts.isStringLiteral(node) || node.parent?.name === node) return;
      scanText(
        'package.json',
        jsonSource.getLineAndCharacterOfPosition(node.getStart(jsonSource)).line + 1,
        node.text,
        key === 'scripts' ? 'npm script' : 'package configuration',
        key === 'scripts'
      );
    });
  }
  for (const file of files) {
    if (
      file === project.lockfile ||
      file === 'package.json' ||
      !configFile.test(file) ||
      sourceFile.test(file)
    )
      continue;
    const absolute = path.join(project.root, file);
    if (!fs.lstatSync(absolute).isFile()) continue;
    fs.readFileSync(absolute, 'utf8')
      .split(/\r?\n/)
      .forEach((line, i) => scanText(file, i + 1, line, 'configuration', true));
  }
  for (const file of source) {
    const sf = program.getSourceFile(path.join(project.root, file));
    if (!sf) continue;
    const line = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const bindings = new Map();
    const definitions = new Set();
    const moduleArguments = new Set();
    let identifiers;
    const uses = (symbol) => (identifiers ??= indexIdentifiers(sf, checker)).get(symbol) ?? [];
    const read = (node, name, kind, member) => record(name, file, line(node), kind, member);
    function isRequire(id) {
      if (!ts.isIdentifier(id)) return false;
      const declarations = checker.getSymbolAtLocation(id)?.declarations ?? [];
      if (id.text === 'require' && !declarations.some(isLocalBinding)) return true;
      // ESM can obtain a CommonJS loader under any name through node:module.
      const init = declarations.find(ts.isVariableDeclaration)?.initializer;
      if (!init || !ts.isCallExpression(init)) return false;
      const factory = init.expression;
      const imported = ts.isPropertyAccessExpression(factory) ? factory.expression : factory;
      const declaration = checker.getSymbolAtLocation(imported)?.declarations?.[0];
      if (!declaration) return false;
      const importNode = ts.findAncestor(declaration, ts.isImportDeclaration);
      if (!importNode || !['module', 'node:module'].includes(importNode.moduleSpecifier.text)) return false;
      return ts.isImportSpecifier(declaration)
        ? (declaration.propertyName ?? declaration.name).text === 'createRequire'
        : ts.isPropertyAccessExpression(factory) && factory.name.text === 'createRequire';
    }
    function bind(target, name, member) {
      if (!target) return;
      if (ts.isIdentifier(target)) {
        const sym = checker.getSymbolAtLocation(target);
        if (sym) {
          if (!bindings.has(sym)) bindings.set(sym, new Map());
          bindings.get(sym).set(name, member);
        }
        definitions.add(target);
      } else if (ts.isObjectBindingPattern(target)) {
        for (const item of target.elements)
          bind(item.name, name, item.propertyName?.text ?? item.name.text ?? member);
      }
    }
    function inspectImport(spec, node, kind) {
      if (!spec) return;
      moduleArguments.add(spec);
      const resolved = new Set(),
        uncertain = new Set();
      for (const { text, complete } of moduleSpecifiers(spec, checker, uses, isRequire)) {
        if (complete) resolved.add(text);
        else {
          const prefix = text.replace(/^.*\bnode_modules\//, '');
          for (const name of names) {
            if (name.startsWith(prefix) || prefix.startsWith(name + '/')) uncertain.add(name);
          }
        }
      }
      for (const name of uncertain)
        results
          .get(name)
          .uncertainties.push({ file, line: line(node), detail: node.getText(sf).slice(0, 180) });
      for (const specifier of resolved) readImport(specifier, node, kind);
    }
    function readImport(specifier, node, kind) {
      const parts = specifier.replace(/^.*\bnode_modules\//, '').split('/');
      const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      if (!results.has(name)) return;
      read(node, name, kind, specifier);
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        bind(clause?.name, name, 'default');
        const group = clause?.namedBindings;
        if (group && ts.isNamespaceImport(group)) bind(group.name, name, '*');
        else
          for (const item of group?.elements ?? []) {
            const member = (item.propertyName ?? item.name).text;
            read(
              item,
              name,
              item.isTypeOnly || clause.isTypeOnly ? 'imported type' : 'imported member',
              member
            );
            bind(item.name, name, member);
          }
      } else if (ts.isImportEqualsDeclaration(node)) {
        bind(node.name, name, '*');
      } else if (ts.isCallExpression(node)) {
        let value = node,
          member = '*';
        if (ts.isPropertyAccessExpression(value.parent) && value.parent.expression === value) {
          value = value.parent;
          member = value.name.text;
          read(value, name, 'member', member);
        }
        if (ts.isAwaitExpression(value.parent)) value = value.parent;
        if (ts.isVariableDeclaration(value.parent)) bind(value.parent.name, name, member);
        if (isPublicValue(value)) read(value, name, 'public export', member);
      }
    }
    // Resolve local identifiers through the compiler so a shadowed parameter has its own identity.
    visit(sf, (node) => {
      if (ts.isImportDeclaration(node))
        inspectImport(node.moduleSpecifier, node, node.importClause ? 'import' : 'side-effect import');
      else if (ts.isExportDeclaration(node)) inspectImport(node.moduleSpecifier, node, 'public export');
      else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
        inspectImport(node.moduleReference.expression, node, 'import');
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
        inspectImport(node.argument.literal, node, 'type import');
      else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name))
        inspectImport(node.name, node, 'module declaration');
      else if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword)
          inspectImport(node.arguments[0], node, 'dynamic import');
        else if (
          isRequire(callee) ||
          (ts.isPropertyAccessExpression(callee) &&
            ((callee.name.text === 'resolve' && isRequire(callee.expression)) ||
              (callee.name.text === 'require' &&
                ts.isIdentifier(callee.expression) &&
                callee.expression.text === 'module' &&
                !checker.getSymbolAtLocation(callee.expression)?.declarations?.some(isLocalBinding))))
        ) {
          inspectImport(node.arguments[0], node, 'require');
        }
      } else if (configFile.test(file) && ts.isStringLiteralLike(node) && !moduleArguments.has(node)) {
        if (['title', 'description'].includes(node.parent.name?.text) && /\s/.test(node.text)) return;
        scanText(file, line(node), node.text, 'configuration');
      }
    });
    for (const directive of sf.typeReferenceDirectives) {
      if (results.has(directive.fileName))
        record(
          directive.fileName,
          file,
          sf.getLineAndCharacterOfPosition(directive.pos).line + 1,
          'type reference',
          directive.fileName
        );
    }
    for (const diagnostic of sf.parseDiagnostics) {
      for (const name of names)
        results
          .get(name)
          .uncertainties.push({
            file,
            line: sf.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
            detail: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
          });
    }
    visit(sf, (node) => {
      if (!ts.isIdentifier(node) || definitions.has(node)) return;
      const parent = node.parent;
      const symbol = identifierSymbol(node, checker);
      const targets = bindings.get(symbol);
      if (!targets) return;
      const access =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node;
      const value = access ? parent : node;
      const use = value.parent;
      const kind = isPublicValue(value)
        ? 'public export'
        : ts.isCallExpression(use) && use.expression === value
          ? 'call'
          : 'use';
      for (const [name, imported] of targets) {
        let member = imported === '*' || imported === 'default' ? node.text : imported;
        if (access)
          member = ts.isPropertyAccessExpression(parent)
            ? parent.name.text
            : parent.argumentExpression.getText(sf);
        read(node, name, kind, member);
      }
    });
  }
  return results;
}
