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

function prefixOf(expr) {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) return expr.head.text;
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return prefixOf(expr.left);
  return '';
}

function staticSpecifier(expr, checker, seen = new Set()) {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isIdentifier(expr)) {
    const declaration = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (
      !declaration ||
      seen.has(declaration) ||
      !ts.isVariableDeclaration(declaration) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer
    )
      return;
    seen.add(declaration);
    return staticSpecifier(declaration.initializer, checker, seen);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticSpecifier(expr.left, checker, new Set(seen));
    const right = staticSpecifier(expr.right, checker, seen);
    if (left !== undefined && right !== undefined) return left + right;
  }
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
    const read = (node, name, kind, member) => record(name, file, line(node), kind, member);
    function isRequire(id) {
      if (!ts.isIdentifier(id)) return false;
      const declarations = checker.getSymbolAtLocation(id)?.declarations ?? [];
      if (
        id.text === 'require' &&
        !declarations.some(
          (d) =>
            ts.isVariableDeclaration(d) ||
            ts.isParameter(d) ||
            ts.isFunctionDeclaration(d) ||
            ts.isImportSpecifier(d)
        )
      )
        return true;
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
        if (sym) bindings.set(sym, { name, member });
        definitions.add(target);
      } else if (ts.isObjectBindingPattern(target)) {
        for (const item of target.elements)
          bind(item.name, name, item.propertyName?.text ?? item.name.text ?? member);
      }
    }
    function inspectImport(spec, node, kind) {
      if (!spec) return;
      const specifier = staticSpecifier(spec, checker);
      if (specifier === undefined) {
        const prefix = prefixOf(spec);
        if (/^(?:\.{1,2}\/|\/|node:|file:)/.test(prefix)) return;
        for (const name of names) {
          if (!prefix || name.startsWith(prefix) || prefix.startsWith(name + '/')) {
            results
              .get(name)
              .uncertainties.push({ file, line: line(node), detail: node.getText(sf).slice(0, 180) });
          }
        }
        return;
      }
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
              callee.getText(sf) === 'module.require'))
        ) {
          inspectImport(node.arguments[0], node, 'require');
        }
      } else if (configFile.test(file) && ts.isStringLiteralLike(node))
        scanText(file, line(node), node.text, 'configuration');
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
      let symbol = checker.getSymbolAtLocation(node);
      if (ts.isExportSpecifier(parent)) symbol = checker.getExportSpecifierLocalTargetSymbol(parent);
      if (ts.isShorthandPropertyAssignment(parent))
        symbol = checker.getShorthandAssignmentValueSymbol(parent);
      const binding = bindings.get(symbol);
      if (!binding) return;
      let member = binding.member === '*' || binding.member === 'default' ? node.text : binding.member,
        value = node;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        member = parent.name.text;
        value = parent;
      }
      if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        member = parent.argumentExpression.getText(sf);
        value = parent;
      }
      const use = value.parent;
      read(
        node,
        binding.name,
        isPublicValue(value)
          ? 'public export'
          : ts.isCallExpression(use) && use.expression === value
            ? 'call'
            : 'use',
        member
      );
    });
  }
  return results;
}
