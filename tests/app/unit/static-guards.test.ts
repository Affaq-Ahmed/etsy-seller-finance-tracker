import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { is, Table } from 'drizzle-orm';
import * as schema from '@/db/schema';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const SRC = path.join(ROOT, 'src');

function files(dir: string, pattern: RegExp): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full, pattern);
    return pattern.test(entry.name) ? [full] : [];
  });
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');
const read = (file: string) => fs.readFileSync(file, 'utf8');
const sourceFiles = files(SRC, /\.(ts|tsx)$/);
const DB_ALLOWED = /^src\/(db\/|server\/db\/|server\/dal\/|server\/auth\/|server\/container\.ts$)/;

/** Static `import ... from '<spec>'` statements with their imported names. */
function imports(source: string): { spec: string; names: string[]; typeOnly: boolean }[] {
  const out: { spec: string; names: string[]; typeOnly: boolean }[] = [];
  // Import clauses never contain quotes or semicolons, so side-effect imports
  // (`import 'server-only';`) cannot be swallowed into the next statement.
  const re = /import\s+(type\s+)?([^'";]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(re)) {
    const clause = match[2] ?? '';
    const names = [...clause.matchAll(/\{([^}]*)\}/g)].flatMap((m) => (m[1] ?? '').split(',').map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0] ?? '').filter(Boolean));
    if (/\*\s+as\s+/.test(clause)) names.push('*');
    out.push({ spec: match[3] ?? '', names, typeOnly: Boolean(match[1]) });
  }
  return out;
}

describe('T17 static guards', () => {
  it('every API route handler is session/tenant guarded or annotated public', () => {
    const routes = files(path.join(SRC, 'app'), /^route\.ts$/);
    expect(routes.length).toBeGreaterThanOrEqual(3);
    for (const file of routes) {
      const source = read(file);
      const guarded = /\b(sessionRoute|tenantRoute)\(/.test(source);
      const isPublic = /^\/\/ public: \S/m.test(source);
      expect(guarded || isPublic, `${rel(file)} must use sessionRoute/tenantRoute or carry a "// public:" annotation`).toBe(true);
    }
  });

  it('every page calls a page guard itself or is annotated public', () => {
    const pages = files(path.join(SRC, 'app'), /^page\.tsx$/);
    for (const file of pages) {
      const source = read(file);
      const guarded = /\b(requireTenant|requireSession|requireOnboardingSession)\(/.test(source);
      const isPublic = /^\/\/ public: \S/m.test(source);
      expect(guarded || isPublic, `${rel(file)} must call a page guard or carry a "// public:" annotation`).toBe(true);
    }
  });

  it('only the DAL, auth, db and container modules touch the database', () => {
    for (const file of sourceFiles) {
      const name = rel(file);
      if (DB_ALLOWED.test(name)) continue;
      for (const imp of imports(read(file))) {
        const forbidden = /^(@\/db\/|drizzle-orm|postgres$)/.test(imp.spec) || (imp.spec === '@/server/db/client' && !imp.typeOnly);
        expect(forbidden, `${name} imports ${imp.spec}`).toBe(false);
      }
    }
  });

  it('the raw executor of a tenant scope is used only inside the DAL', () => {
    for (const file of sourceFiles) {
      const name = rel(file);
      if (name.startsWith('src/server/dal/')) continue;
      expect(/\.executor\b/.test(read(file)), `${name} reaches into scope.executor`).toBe(false);
    }
  });

  it('every DAL query that uses the executor constrains each table with tenantEq or an explicit tenant predicate', () => {
    for (const file of files(path.join(SRC, 'server', 'dal'), /\.ts$/)) {
      const source = read(file);
      if (!/scope\.executor/.test(source)) continue;
      expect(/tenantEq\(|scope\.tenant\.accountId|\$\{tenant\}/.test(source), `${rel(file)} uses the executor without a tenant predicate`).toBe(true);
    }
  });

  it('TenantId values are created only by the session resolver', () => {
    for (const file of sourceFiles) {
      const name = rel(file);
      if (name === 'src/server/auth/session.ts') continue;
      expect(/as\s+TenantId\b/.test(read(file)), `${name} casts to TenantId`).toBe(false);
      expect(/brandTenantId/.test(read(file)), `${name} references brandTenantId`).toBe(false);
    }
  });

  it('client components never import server modules', () => {
    for (const file of sourceFiles) {
      const source = read(file);
      if (!/^['"]use client['"]/m.test(source)) continue;
      for (const imp of imports(source)) {
        expect(/^@\/(server|db)\//.test(imp.spec), `${rel(file)} imports ${imp.spec}`).toBe(false);
      }
    }
  });

  it('all server modules are marked server-only', () => {
    for (const file of files(path.join(SRC, 'server'), /\.ts$/)) {
      const name = rel(file);
      if (name === 'src/server/auth/tenant-context.ts' || name === 'src/server/db/errors.ts') continue; // types / pure helpers only
      expect(/^import 'server-only';/m.test(read(file)), `${name} must import 'server-only'`).toBe(true);
    }
  });
});

describe('T18 cache safety', () => {
  it('no cache directive anywhere in src (session and tenant data are never cached)', () => {
    for (const file of sourceFiles) {
      // A directive is a statement on its own line; comments that mention it do not count.
      expect(/^\s*['"]use cache(:\s*[\w-]+)?['"];?\s*$/m.test(read(file)), `${rel(file)} uses a cache directive`).toBe(false);
    }
  });

  it('no route segment caching overrides on API routes', () => {
    for (const file of files(path.join(SRC, 'app', 'api'), /^route\.ts$/)) {
      expect(/export const (revalidate|dynamic|fetchCache)\b/.test(read(file)), `${rel(file)} overrides caching`).toBe(false);
    }
  });
});

describe('T16 tenant table coverage meta-test', () => {
  const exportsOfSchema: unknown[] = Object.values(schema);
  const tables = exportsOfSchema.filter((value): value is PgTable => is(value, Table));
  const tenantTables = tables
    .map((table) => getTableConfig(table))
    .filter((config) => config.columns.some((column) => column.name === 'account_id') && config.name !== 'account')
    .map((config) => config.name)
    .sort();

  // Tables exposed through the DAL (M2, Phase 2a and Phase 2b Slices 1 and 2), with their DAL module.
  const EXPOSED: Record<string, string> = {
    account_settings: 'src/server/dal/account-settings.ts',
    financial_accounts: 'src/server/dal/financial-accounts.ts',
    audit_logs: 'src/server/dal/audit-logs.ts',
    suppliers: 'src/server/dal/suppliers.ts',
    products: 'src/server/dal/products.ts',
    orders: 'src/server/dal/orders.ts',
    order_items: 'src/server/dal/order-items.ts',
    supplier_purchases: 'src/server/dal/supplier-purchases.ts',
    supplier_purchase_items: 'src/server/dal/supplier-purchase-items.ts',
    journal_entries: 'src/server/dal/journal.ts',
    journal_lines: 'src/server/dal/journal.ts',
    // Phase 2b, Slice 1 (cross-tenant tests in expenses-isolation).
    expense_categories: 'src/server/dal/expense-categories.ts',
    expenses: 'src/server/dal/expenses.ts',
    // Phase 2b, Slice 2 (cross-tenant tests in refunds-isolation).
    refunds: 'src/server/dal/refunds.ts',
    // Phase 2b, Slice 3 (cross-tenant tests in supplier-refunds-isolation).
    supplier_refunds: 'src/server/dal/supplier-refunds.ts',
    // Phase 3, Slice S2 (cross-tenant tests in payouts-isolation).
    payout_eligibility: 'src/server/dal/payout-eligibility.ts',
    payout_batches: 'src/server/dal/payout-batches.ts',
    payout_batch_items: 'src/server/dal/payout-batches.ts',
  };
  const exportName = (tableName: string) => Object.entries(schema).find(([, value]) => is(value, Table) && getTableConfig(value as PgTable).name === tableName)?.[0];

  it('finds all 34 tenant-owned tables', () => {
    expect(tenantTables).toHaveLength(34);
  });

  it('every exposed tenant table has a DAL module and cross-tenant tests', () => {
    const isolationDir = path.join(ROOT, 'tests/app/db');
    const isolationTests = files(isolationDir, /isolation\.test\.ts$/).map(read).join('\n');
    for (const [table, dalModule] of Object.entries(EXPOSED)) {
      expect(tenantTables).toContain(table);
      const name = exportName(table);
      expect(name, `${table} export`).toBeDefined();
      expect(fs.existsSync(path.join(ROOT, dalModule)), `${dalModule} exists`).toBe(true);
      expect(read(path.join(ROOT, dalModule))).toContain(name);
      expect(isolationTests, `cross-tenant tests cover ${table}`).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it('tables not yet exposed are imported by no application code', () => {
    const notExposed = new Set(tenantTables.filter((table) => !(table in EXPOSED)).map((table) => exportName(table)));
    expect(notExposed.size).toBe(16);
    for (const file of sourceFiles) {
      const name = rel(file);
      if (name.startsWith('src/db/')) continue;
      for (const imp of imports(read(file))) {
        if (imp.spec !== '@/db/schema') continue;
        for (const imported of imp.names) {
          if (imported === '*') {
            expect(name, 'only the db client may import the whole schema').toBe('src/server/db/client.ts');
            continue;
          }
          expect(notExposed.has(imported), `${name} imports unexposed tenant table ${imported}`).toBe(false);
        }
      }
    }
  });
});

describe('D3 helper guards', () => {
  /**
   * Production files allowed to import a D3 helper.
   * Empty until S10b, which replaces this whitelist with the withdrawal service.
   */
  const D3_PRODUCTION_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {};
  const D3_HELPERS = new Set(['roundHalfEven', 'divideToScale', 'multiplyToScale', 'formatScaled']);

  function importedD3Helpers(source: string): string[] {
    const found: string[] = [];
    const take = (names: string[]) => {
      if (names.includes('*')) found.push(...D3_HELPERS);
      else found.push(...names.filter((name) => D3_HELPERS.has(name)));
    };
    const isMoneyModule = (spec: string) => spec === '@/lib/money' || /(?:^|\/)lib\/money(?:\.ts)?$/.test(spec);
    for (const imp of imports(source)) {
      if (isMoneyModule(imp.spec)) take(imp.names);
    }
    const reexport = /export\s+(?:type\s+)?(?:\*|\{([^}]*)\})\s+from\s+['"]([^'"]+)['"]/g;
    for (const match of source.matchAll(reexport)) {
      if (!isMoneyModule(match[2] ?? '')) continue;
      if (match[1] === undefined) take(['*']);
      else take(match[1].split(',').map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0] ?? '').filter(Boolean));
    }
    return found;
  }

  it('production code does not import the D3 helpers before S10b', () => {
    for (const file of sourceFiles) {
      const name = rel(file);
      if (name === 'src/lib/money.ts') continue;
      for (const helper of importedD3Helpers(read(file))) {
        expect(D3_PRODUCTION_ALLOWLIST[name] ?? [], `${name} imports ${helper}`).toContain(helper);
      }
    }
  });

  it('money.ts does not coerce values with Number(), parseFloat() or parseInt()', () => {
    const source = read(path.join(SRC, 'lib/money.ts'));
    expect(source).not.toMatch(/\bNumber\s*\(/);
    expect(source).not.toMatch(/\bparseFloat\s*\(/);
    expect(source).not.toMatch(/\bparseInt\s*\(/);
  });
});

describe('Phase 3 audit_logs immutability and P7 boundary guards', () => {
  it('audit_logs rows are never updated anywhere in src', () => {
    for (const file of sourceFiles) {
      const source = read(file);
      const name = rel(file);
      expect(/\.\s*update\s*\(\s*auditLogs\b/.test(source), `${name} updates auditLogs`).toBe(false);
      expect(/\bUPDATE\s+"?audit_logs"?\b/i.test(source), `${name} runs SQL UPDATE on audit_logs`).toBe(false);
    }
  });

  it('audit_logs rows are never deleted anywhere in src', () => {
    for (const file of sourceFiles) {
      const source = read(file);
      const name = rel(file);
      expect(/\.\s*delete\s*\(\s*auditLogs\b/.test(source), `${name} deletes auditLogs`).toBe(false);
      expect(/\bDELETE\s+FROM\s+"?audit_logs"?\b/i.test(source), `${name} runs SQL DELETE on audit_logs`).toBe(false);
    }
  });

  it('order, purchase, expense, refund and settings services never import payout modules (P7)', () => {
    const isolatedDirs = ['orders', 'purchases', 'expenses', 'refunds', 'supplier-refunds', 'settings'];
    for (const dir of isolatedDirs) {
      for (const file of files(path.join(SRC, 'server', dir), /\.ts$/)) {
        const name = rel(file);
        for (const imp of imports(read(file))) {
          const touchesPayouts = /^@\/server\/(payouts\/|dal\/payout-)/.test(imp.spec)
            || /(?:^|\/)server\/(?:payouts\/|dal\/payout-)/.test(imp.spec)
            || /^\.\.\/(payouts\/|dal\/payout-)/.test(imp.spec);
          expect(touchesPayouts, `${name} imports payout module ${imp.spec}`).toBe(false);
        }
      }
    }
  });
});
