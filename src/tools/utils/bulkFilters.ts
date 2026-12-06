/**
 * Filter keys Paperless honours when edit_documents_bulk selects with
 * `all: true`: upstream DocumentFilterSet's filters plus the full-text search
 * parameters. Paperless silently ignores any other key (and any value it
 * cannot parse), which turns a typo into "change every document" — so the
 * tool refuses keys outside this list. schema_coverage.e2e keeps it in sync.
 */
export const BULK_SELECTION_FILTER_KEYS: ReadonlySet<string> = new Set([
  "added__date__gt",
  "added__date__gte",
  "added__date__lt",
  "added__date__lte",
  "added__day",
  "added__gt",
  "added__gte",
  "added__lt",
  "added__lte",
  "added__month",
  "added__year",
  "archive_serial_number",
  "archive_serial_number__gt",
  "archive_serial_number__gte",
  "archive_serial_number__isnull",
  "archive_serial_number__lt",
  "archive_serial_number__lte",
  "checksum__icontains",
  "checksum__iendswith",
  "checksum__iexact",
  "checksum__istartswith",
  "content__icontains",
  "content__iendswith",
  "content__iexact",
  "content__istartswith",
  "correspondent__id",
  "correspondent__id__in",
  "correspondent__id__none",
  "correspondent__isnull",
  "correspondent__name__icontains",
  "correspondent__name__iendswith",
  "correspondent__name__iexact",
  "correspondent__name__istartswith",
  "created__date__gt",
  "created__date__gte",
  "created__date__lt",
  "created__date__lte",
  "created__day",
  "created__gt",
  "created__gte",
  "created__lt",
  "created__lte",
  "created__month",
  "created__year",
  "custom_field_query",
  "custom_fields__icontains",
  "custom_fields__id__all",
  "custom_fields__id__in",
  "custom_fields__id__none",
  "document_type__id",
  "document_type__id__in",
  "document_type__id__none",
  "document_type__isnull",
  "document_type__name__icontains",
  "document_type__name__iendswith",
  "document_type__name__iexact",
  "document_type__name__istartswith",
  "has_custom_fields",
  "has_duplicates",
  "id",
  "id__in",
  "is_in_inbox",
  "is_tagged",
  "mime_type",
  "modified__date__gt",
  "modified__date__gte",
  "modified__date__lt",
  "modified__date__lte",
  "modified__day",
  "modified__gt",
  "modified__gte",
  "modified__lt",
  "modified__lte",
  "modified__month",
  "modified__year",
  "original_filename__icontains",
  "original_filename__iendswith",
  "original_filename__iexact",
  "original_filename__istartswith",
  "owner__id",
  "owner__id__in",
  "owner__id__none",
  "owner__isnull",
  "shared_by__id",
  "storage_path__id",
  "storage_path__id__in",
  "storage_path__id__none",
  "storage_path__isnull",
  "storage_path__name__icontains",
  "storage_path__name__iendswith",
  "storage_path__name__iexact",
  "storage_path__name__istartswith",
  "tags__id",
  "tags__id__all",
  "tags__id__in",
  "tags__id__none",
  "tags__name__icontains",
  "tags__name__iendswith",
  "tags__name__iexact",
  "tags__name__istartswith",
  "title__icontains",
  "title__iendswith",
  "title__iexact",
  "title__istartswith",
  "title_content",
  // full-text search, resolved through the search index
  "text",
  "title_search",
  "query",
  "more_like_id",
]);

/**
 * Paperless parses these filter values and silently drops one it can't parse, which selects every
 * document (probed on 3.5.1: `tags__id__all=3,` and `is_tagged=maybe` match everything). The
 * values are checked as strings, because the tool sends every filter value as one (see documents.ts). Other
 * keys (numbers, dates) answer HTTP 400 to a bad value, so they need no check here.
 */
const ID_LIST_KEY = /(^|__)id__(in|all|none)$/;
const BOOLEAN_KEY = /(__isnull$|^(is_tagged|has_custom_fields|has_duplicates)$)/;

/** The problem with a select-all filter value Paperless would ignore, or undefined when it is fine. */
export function ignoredFilterProblem(key: string, value: unknown): string | undefined {
  const text = String(value);
  if (ID_LIST_KEY.test(key) && !/^[1-9]\d*(,[1-9]\d*)*$/.test(text)) {
    return `Filter '${key}' is not a list of ids; Paperless would ignore it and change every document.`;
  }
  // Probed on 3.5.1: is_in_inbox accepts exactly "true" and "false"; the other boolean filters also take 1, 0 and any case.
  const booleanValue = key === "is_in_inbox" ? /^(true|false)$/ : /^(true|false|1|0)$/i;
  if ((key === "is_in_inbox" || BOOLEAN_KEY.test(key)) && !booleanValue.test(text)) {
    return `Filter '${key}' is not true or false; Paperless would ignore it and change every document.`;
  }
  return undefined;
}
