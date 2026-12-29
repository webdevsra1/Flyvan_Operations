import type { PropsWithChildren } from 'hono/jsx';

export function Card({
  title,
  subtitle,
  actions,
  className = '',
  children,
}: PropsWithChildren<{
  title?: string;
  subtitle?: string;
  actions?: unknown;
  className?: string;
}>) {
  return (
    <section class={`rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs sm:p-6 print-clean ${className}`}>
      {(title || subtitle || actions) && (
        <div class="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            {title && <h2 class="text-lg font-bold tracking-tight text-slate-900">{title}</h2>}
            {subtitle && <p class="mt-0.5 text-sm text-slate-600">{subtitle}</p>}
          </div>
          {actions && <div class="flex flex-wrap items-center gap-2 no-print">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function StatCard({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: 'default' | 'brand' | 'success' | 'warning' | 'danger';
}) {
  const toneStyles: Record<string, string> = {
    default: 'border-slate-200 bg-white text-slate-900',
    brand: 'border-brand-200 bg-brand-50/70 text-brand-900',
    success: 'border-emerald-200 bg-emerald-50/70 text-emerald-950',
    warning: 'border-amber-200 bg-amber-50/70 text-amber-950',
    danger: 'border-rose-200 bg-rose-50/70 text-rose-950',
  };

  return (
    <div class={`rounded-xl border p-4 shadow-2xs ${toneStyles[tone]}`}>
      <div class="text-xs font-semibold uppercase tracking-wider text-slate-500">{label}</div>
      <div class="mt-1.5 text-2xl font-extrabold tracking-tight">{value}</div>
      {hint && <div class="mt-1 text-xs text-slate-600">{hint}</div>}
    </div>
  );
}

export function Badge({
  text,
  tone = 'slate',
}: {
  text: string;
  tone?: 'slate' | 'green' | 'amber' | 'red' | 'purple' | 'blue';
}) {
  const styles: Record<string, string> = {
    slate: 'bg-slate-100 text-slate-700 ring-slate-200',
    green: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
    amber: 'bg-amber-50 text-amber-800 ring-amber-200',
    red: 'bg-rose-50 text-rose-700 ring-rose-200',
    purple: 'bg-brand-50 text-brand-700 ring-brand-200',
    blue: 'bg-sky-50 text-sky-700 ring-sky-200',
  };

  return (
    <span class={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold leading-4 ring-1 ring-inset ${styles[tone]}`}>
      {text}
    </span>
  );
}

export function Alert({
  message,
  tone = 'error',
  title,
}: {
  message?: string | null;
  tone?: 'error' | 'success' | 'warning' | 'info';
  title?: string;
}) {
  if (!message) return null;
  const styles: Record<string, string> = {
    error: 'border-rose-300 bg-rose-50 text-rose-900',
    success: 'border-emerald-300 bg-emerald-50 text-emerald-900',
    warning: 'border-amber-300 bg-amber-50 text-amber-900',
    info: 'border-brand-200 bg-brand-50 text-brand-900',
  };

  return (
    <div role={tone === 'error' ? 'alert' : 'status'} class={`mb-4 rounded-xl border px-4 py-3 text-sm ${styles[tone]}`}>
      {title && <div class="font-bold">{title}</div>}
      <div>{message}</div>
    </div>
  );
}

export function Field({
  label,
  hint,
  required = false,
  className = '',
  children,
}: PropsWithChildren<{
  label: string;
  hint?: string;
  required?: boolean;
  className?: string;
}>) {
  return (
    <label class={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      <span class="block text-xs font-semibold uppercase tracking-wide leading-4 text-slate-700">
        {label}
        {required && <span class="ml-0.5 text-rose-600">*</span>}
      </span>
      {children}
      {hint && <span class="block text-xs leading-snug text-slate-500">{hint}</span>}
    </label>
  );
}

export function PrimaryButton({
  label,
  type = 'submit',
  className = '',
}: {
  label: string;
  type?: 'submit' | 'button';
  className?: string;
}) {
  return (
    <button
      type={type}
      class={`inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white shadow-xs transition hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:opacity-60 cursor-pointer ${className}`}
    >
      {label}
    </button>
  );
}

export function SecondaryButton({
  label,
  href,
  type = 'button',
  className = '',
  dataCopy,
  dataPrint = false,
}: {
  label: string;
  href?: string;
  type?: 'submit' | 'button';
  className?: string;
  dataCopy?: string;
  dataPrint?: boolean;
}) {
  const cls = `inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-semibold text-slate-700 shadow-2xs transition hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 cursor-pointer ${className}`;
  if (href) {
    return (
      <a href={href} class={cls}>
        {label}
      </a>
    );
  }
  return (
    <button type={type} class={cls} data-copy={dataCopy} data-print={dataPrint ? '1' : undefined}>
      {label}
    </button>
  );
}

export function DataTable({
  headers,
  rows,
  rowClass,
  compact = false,
  tableClassName = '',
  colClasses,
}: {
  headers: string[];
  rows: Array<Array<unknown>>;
  rowClass?: (row: Array<unknown>, index: number) => string;
  compact?: boolean;
  tableClassName?: string;
  colClasses?: string[];
}) {
  const sortable = rows.length > 1;
  const filterable = rows.length >= 6;
  const thPad = compact ? 'whitespace-normal leading-tight px-2 py-2 text-[11px]' : 'whitespace-nowrap px-3.5 py-2.5';
  const tdPad = compact ? 'whitespace-normal px-2 py-2 align-top text-xs text-slate-800' : 'whitespace-pre-line px-3.5 py-2.5 align-top text-slate-800';
  const tblCls = tableClassName || 'min-w-full';
  return (
    <div data-table-wrap class="space-y-2">
      {filterable && (
        <div class="flex flex-wrap items-center justify-between gap-2 no-print">
          <input
            type="search"
            data-table-filter
            placeholder="Filter table..."
            aria-label="Filter table rows"
            class="control-sm max-w-xs"
          />
          <span class="text-xs text-slate-500">
            <strong data-table-count>{rows.length}</strong> row{rows.length === 1 ? '' : 's'}
          </span>
        </div>
      )}
      <div class="overflow-x-auto rounded-xl border border-slate-200">
        <table data-sort-table={sortable ? '1' : undefined} class={`${tblCls} divide-y divide-slate-200 text-left text-sm`}>
          <thead class="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-600">
            <tr>
              {headers.map((h, colIdx) => (
                <th scope="col" class={`${thPad} ${colClasses?.[colIdx] ?? ''}`}>
                  {sortable ? (
                    <button
                      type="button"
                      data-sort-th={String(colIdx)}
                      class="inline-flex items-center gap-1 text-left font-semibold uppercase tracking-wider text-inherit hover:text-brand-700 cursor-pointer"
                    >
                      <span>{h}</span>
                      <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-60 no-print">⇅</span>
                    </button>
                  ) : (
                    h
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 bg-white">
            {rows.map((row, idx) => (
              <tr class={rowClass ? rowClass(row, idx) : 'hover:bg-slate-50/70'}>
                {row.map((cell, colIdx) => (
                  <td class={`${tdPad} ${colClasses?.[colIdx] ?? ''}`}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
