export const CUSTOM_FIELD_VALUE_DESCRIPTION =
  "The value for the custom field. For monetary fields, use currency code prefix format (e.g., USD10.00, GBP123.45, EUR9.99) — NOT trailing symbol format (e.g., 10.00$). For documentlink fields, use a single document ID (e.g., 123) or an array of document IDs (e.g., [123, 456]).";

export const CUSTOM_FIELD_QUERY_DESCRIPTION =
  'Custom-field filter as a JSON expression passed as a string. A condition is [field, operator, value], where field is the custom field\'s name or ID. Combine conditions with ["AND", [cond, …]] or ["OR", [cond, …]], and negate with ["NOT", cond]. Valid operators depend on the field\'s data type (e.g. exact, in, isnull, exists, icontains, gt, gte, lt, lte, range); pick an invalid one and Paperless names the valid ones. Date fields also take relative expressions, resolved when the query runs: "today", "in 30 days", "1 month ago". Examples: \'["Amount", "gte", 100]\', \'["AND", [["Due", "lt", "2026-10-01"], ["Paid", "exact", false]]]\', \'["Expiry", "range", ["today", "in 30 days"]]\'.';

// Paperless counts hidden version records (documents with a root_document) in
// document_count, but list_documents never returns them.
export const DOCUMENT_COUNT_NOTE =
  " document_count also counts hidden older versions of documents (records from upload_document_version or merge_documents_as_versions), which list_documents never returns, so it can be higher than what list_documents finds for the same filter: that gap is not a permissions problem.";

// Upstream runs add_inbox_tags and automatic matching on a consumed version
// record, and merge_as_versions leaves the merged documents' tags in place.
export const VERSION_TAGS_NOTE =
  " The hidden version records keep tags of their own (Paperless gives an uploaded version the inbox tag, and merged documents keep the tags they had), which still count in each tag's document_count. To clear the inbox tag from a version, use edit_documents_bulk method remove_tag with the version's id from get_document's `versions`.";
