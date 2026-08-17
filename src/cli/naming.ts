// Domain-name derivation for the scaffolder. Templates are REAL compiling
// TypeScript for a sample domain called 'widgets'; generation is identifier
// renaming, not string-template interpolation — which is why names must be
// single lowercase words (multi-word names would need kebab/camel/Pascal
// forms that diverge, and the rename would corrupt import paths).

export interface DomainNames {
  /** the domain as given: 'invoices' — folder name, module key, dotted prefix */
  plural: string;
  /** naive singular (trailing 's' stripped): 'invoice' — file names, variables */
  singular: string;
  /** 'Invoices' */
  pascalPlural: string;
  /** 'Invoice' — entity, message, event class names */
  pascalSingular: string;
}

export function validateDomainName(name: string): void {
  if (!/^[a-z][a-z0-9]*$/.test(name)) {
    throw new Error(
      `domain name '${name}' must be a single lowercase word ([a-z][a-z0-9]*), ` +
        `e.g. 'invoices' or 'billing'. For multi-word domains, scaffold a ` +
        `single-word name and rename by hand.`,
    );
  }
  if (name === 'widgets' || name === 'widget') return; // the template's own name is fine
}

export function domainNames(name: string): DomainNames {
  validateDomainName(name);
  const plural = name;
  const singular = name.endsWith('s') && name.length > 3 ? name.slice(0, -1) : name;
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
  return { plural, singular, pascalPlural: cap(plural), pascalSingular: cap(singular) };
}

/** Rename template content/file names from the 'widgets' sample domain.
 *  Longest tokens first so 'widgets' never partially matches inside 'widget'. */
export function renameFromWidgets(text: string, names: DomainNames): string {
  return text
    .replaceAll('Widgets', names.pascalPlural)
    .replaceAll('Widget', names.pascalSingular)
    .replaceAll('widgets', names.plural)
    .replaceAll('widget', names.singular);
}
