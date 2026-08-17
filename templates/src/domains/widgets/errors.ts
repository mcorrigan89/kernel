// Typed business failures — returned as Err values, never thrown. Three
// audiences per error: code (machines), kind (HTTP status + agent guidance),
// userMessage (humans, safe to display).
import { DomainError } from '@mcorrigan89/kernel';

export class WidgetNotFound extends DomainError {
  readonly code = 'widgets.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That widget could not be found.';
}

export class WidgetAlreadyArchived extends DomainError {
  readonly code = 'widgets.already_archived';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'This widget has already been archived.';
}
