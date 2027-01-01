import axios, { AxiosResponse, ResponseType } from "axios";
import FormData from "form-data";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import {
  BulkEditDocumentsResult,
  BulkEditParameters,
  Correspondent,
  CustomField,
  Document,
  DocumentsResponse,
  DocumentType,
  GetCorrespondentsResponse,
  GetCustomFieldsResponse,
  GetDocumentTypesResponse,
  GetSavedViewsResponse,
  GetStoragePathsResponse,
  GetTagsResponse,
  SavedView,
  StoragePath,
  Tag,
} from "./types";
import { describeErrorBody, headersToObject, scrubCredentials } from "./utils";

const httpAgent = new HttpAgent({
  keepAlive: true,
  keepAliveMsecs: 1000,
  timeout: 30000,
});
const httpsAgent = new HttpsAgent({
  keepAlive: true,
  keepAliveMsecs: 1000,
  timeout: 30000,
});

export const client = axios.create({
  timeout: 60000,
  httpAgent,
  httpsAgent,
});

/**
 * Hard ceiling on one API call, connect to last byte. `client.timeout`
 * only fires after 60s of socket *inactivity*, so a response that keeps
 * trickling in can outlive it; this bounds the whole call so an agent gets an
 * error instead of silence. Binary reads (`requestRaw` unless it's a write)
 * get `READ_DEADLINE_MS` instead, since a large file can legitimately take longer.
 */
export const REQUEST_DEADLINE_MS = 90_000;

/** Hard ceiling on one binary read (download, preview, thumbnail). */
export const READ_DEADLINE_MS = 120_000;

export interface PostDocumentMetadata {
  title?: string;
  created?: string;
  correspondent?: number;
  document_type?: number;
  storage_path?: number;
  tags?: number[];
  archive_serial_number?: number;
  custom_fields?: number[];
}

export class PaperlessAPI {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly deadlineMs: number = REQUEST_DEADLINE_MS
  ) {}

  async request<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}/api${path}`;
    const isJson = !options.body || typeof options.body === "string";

    const mergedHeaders = {
      Authorization: `Token ${this.token}`,
      Accept: "application/json",
      "Accept-Language": "en-US,en;q=0.9",
      ...(isJson ? { "Content-Type": "application/json" } : {}),
      ...headersToObject(options.headers),
    };

    const method = options.method || "GET";
    try {
      const response = await client<T>({
        url,
        method,
        headers: mergedHeaders,
        data: options.body,
        signal: AbortSignal.timeout(this.deadlineMs),
      });
      return response.data;
    } catch (error: unknown) {
      throw this.toError(error, method, path);
    }
  }

  /** An Error whose text can't carry this client's token, even if Paperless echoed it. */
  private error(message: string, extra: Record<string, unknown> = {}): Error {
    return Object.assign(new Error(scrubCredentials(message, this.token)), extra);
  }

  private toError(error: unknown, method: string, path: string): Error {
    if (axios.isCancel(error)) {
      const advice =
        method.toUpperCase() === "GET"
          ? "Retry with a smaller page_size or narrower filters; if it keeps happening, check the Paperless server's load and logs."
          : "The change may already have been applied — check the current state before retrying.";
      return new Error(
        `Paperless did not finish responding within ${this.deadlineMs / 1000}s (${method} ${path}). ${advice}`
      );
    }
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const parts = [describeErrorBody(error.response?.data) || error.message];
      if (status) parts.push(`(HTTP ${status})`);
      // `status` lets callers tell a refusal (401/403) from an outage;
      // `code` (e.g. ECONNREFUSED) names the kind of outage.
      return this.error(parts.join(" "), { status, code: error.code });
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  async bulkEditDocuments(
    documents: number[],
    method: string,
    parameters: BulkEditParameters = {},
    selectAll?: { filters: Record<string, unknown>; excluded_documents?: number[] }
  ): Promise<BulkEditDocumentsResult> {
    return this.request<BulkEditDocumentsResult>("/documents/bulk_edit/", {
      method: "POST",
      body: JSON.stringify({
        documents,
        method,
        parameters,
        ...(selectAll ? { all: true, ...selectAll } : {}),
      }),
    });
  }

  async postDocument(
    document: Buffer,
    filename: string,
    metadata: PostDocumentMetadata = {}
  ): Promise<string> {
    const formData = new FormData();
    formData.append("document", document, { filename });

    if (metadata.title) formData.append("title", metadata.title);
    if (metadata.created) formData.append("created", metadata.created);
    if (metadata.correspondent !== undefined)
      formData.append("correspondent", String(metadata.correspondent));
    if (metadata.document_type !== undefined)
      formData.append("document_type", String(metadata.document_type));
    if (metadata.storage_path !== undefined)
      formData.append("storage_path", String(metadata.storage_path));
    if (metadata.tags) {
      metadata.tags.forEach((tag) => formData.append("tags", String(tag)));
    }
    if (metadata.archive_serial_number !== undefined) {
      formData.append(
        "archive_serial_number",
        String(metadata.archive_serial_number)
      );
    }
    if (metadata.custom_fields) {
      metadata.custom_fields.forEach((field) =>
        formData.append("custom_fields", String(field))
      );
    }

    const path = "/documents/post_document/";
    try {
      const response = await client.post<string>(
        `${this.baseUrl}/api${path}`,
        formData,
        {
          headers: {
            Authorization: `Token ${this.token}`,
            ...formData.getHeaders(),
          },
        }
      );
      return response.data;
    } catch (error: unknown) {
      throw this.toError(error, "POST", path);
    }
  }

  async uploadDocumentVersion(
    id: number,
    document: Buffer,
    filename: string,
    versionLabel?: string
  ): Promise<string> {
    const formData = new FormData();
    formData.append("document", document, { filename });
    if (versionLabel) formData.append("version_label", versionLabel);
    const path = `/documents/${id}/update_version/`;
    try {
      const response = await client.post<string>(
        `${this.baseUrl}/api${path}`,
        formData,
        {
          headers: {
            Authorization: `Token ${this.token}`,
            ...formData.getHeaders(),
          },
        }
      );
      return response.data;
    } catch (error: unknown) {
      throw this.toError(error, "POST", path);
    }
  }

  async getDocuments(query = ""): Promise<DocumentsResponse> {
    return this.request<DocumentsResponse>(`/documents/${query}`);
  }

  async getDocument(id: number, fields?: string[]): Promise<Document> {
    const query = fields?.length ? `?fields=${fields.join(",")}` : "";
    return this.request<Document>(`/documents/${id}/${query}`);
  }

  async updateDocument(id: number, data: Partial<Document>): Promise<Document> {
    return this.request<Document>(`/documents/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteDocument(id: number): Promise<void> {
    return this.request<void>(`/documents/${id}/`, {
      method: "DELETE",
    });
  }

  async searchDocuments(
    query: string,
    mode: "query" | "text" | "title" = "query"
  ): Promise<DocumentsResponse> {
    // Paperless's full-text parameters: `query` (advanced syntax), `text`
    // (plain words) and `title_search` (titles only).
    const param = mode === "title" ? "title_search" : mode;
    return this.request<DocumentsResponse>(
      `/documents/?${param}=${encodeURIComponent(query)}`
    );
  }

  async downloadDocument(
    id: number,
    asOriginal = false,
    signal?: AbortSignal
  ): Promise<AxiosResponse<ArrayBuffer>> {
    const query = asOriginal ? "?original=true" : "";
    return this.requestRaw(`/documents/${id}/download/${query}`, { signal });
  }

  async getThumbnail(id: number, signal?: AbortSignal): Promise<AxiosResponse<ArrayBuffer>> {
    return this.requestRaw(`/documents/${id}/thumb/`, { signal });
  }

  async getTags(queryString?: string): Promise<GetTagsResponse> {
    const url = queryString ? `/tags/?${queryString}` : "/tags/";
    return this.request<GetTagsResponse>(url);
  }

  async createTag(data: Partial<Tag>): Promise<Tag> {
    return this.request<Tag>("/tags/", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getTag(id: number): Promise<Tag> {
    return this.request<Tag>(`/tags/${id}/`);
  }

  async updateTag(id: number, data: Partial<Tag>): Promise<Tag> {
    return this.request<Tag>(`/tags/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteTag(id: number): Promise<void> {
    return this.request<void>(`/tags/${id}/`, {
      method: "DELETE",
    });
  }

  async getCorrespondents(
    queryString?: string
  ): Promise<GetCorrespondentsResponse> {
    const url = queryString
      ? `/correspondents/?${queryString}`
      : "/correspondents/";
    return this.request<GetCorrespondentsResponse>(url);
  }

  async getCorrespondent(id: number): Promise<Correspondent> {
    return this.request<Correspondent>(`/correspondents/${id}/`);
  }

  async createCorrespondent(
    data: Partial<Correspondent>
  ): Promise<Correspondent> {
    return this.request<Correspondent>("/correspondents/", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateCorrespondent(
    id: number,
    data: Partial<Correspondent>
  ): Promise<Correspondent> {
    return this.request<Correspondent>(`/correspondents/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteCorrespondent(id: number): Promise<void> {
    return this.request<void>(`/correspondents/${id}/`, {
      method: "DELETE",
    });
  }

  async getDocumentTypes(queryString?: string): Promise<GetDocumentTypesResponse> {
    const url = queryString ? `/document_types/?${queryString}` : "/document_types/";
    return this.request<GetDocumentTypesResponse>(url);
  }

  async createDocumentType(data: Partial<DocumentType>): Promise<DocumentType> {
    return this.request<DocumentType>("/document_types/", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateDocumentType(
    id: number,
    data: Partial<DocumentType>
  ): Promise<DocumentType> {
    return this.request<DocumentType>(`/document_types/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteDocumentType(id: number): Promise<void> {
    return this.request<void>(`/document_types/${id}/`, {
      method: "DELETE",
    });
  }

  async getCustomFields(queryString?: string): Promise<GetCustomFieldsResponse> {
    const url = queryString ? `/custom_fields/?${queryString}` : "/custom_fields/";
    return this.request<GetCustomFieldsResponse>(url);
  }

  async getCustomField(id: number): Promise<CustomField> {
    return this.request<CustomField>(`/custom_fields/${id}/`);
  }

  async createCustomField(data: Partial<CustomField>): Promise<CustomField> {
    return this.request<CustomField>("/custom_fields/", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateCustomField(
    id: number,
    data: Partial<CustomField>
  ): Promise<CustomField> {
    return this.request<CustomField>(`/custom_fields/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteCustomField(id: number): Promise<void> {
    return this.request<void>(`/custom_fields/${id}/`, {
      method: "DELETE",
    });
  }

  async getStoragePaths(
    queryString?: string
  ): Promise<GetStoragePathsResponse> {
    const url = queryString
      ? `/storage_paths/?${queryString}`
      : "/storage_paths/";
    return this.request<GetStoragePathsResponse>(url);
  }

  async getStoragePath(id: number): Promise<StoragePath> {
    return this.request<StoragePath>(`/storage_paths/${id}/`);
  }

  async createStoragePath(
    data: Partial<StoragePath>
  ): Promise<StoragePath> {
    return this.request<StoragePath>("/storage_paths/", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateStoragePath(
    id: number,
    data: Partial<StoragePath>
  ): Promise<StoragePath> {
    return this.request<StoragePath>(`/storage_paths/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteStoragePath(id: number): Promise<void> {
    return this.request<void>(`/storage_paths/${id}/`, {
      method: "DELETE",
    });
  }

  async getSavedViews(
    queryString?: string
  ): Promise<GetSavedViewsResponse> {
    const url = queryString
      ? `/saved_views/?${queryString}`
      : "/saved_views/";
    return this.request<GetSavedViewsResponse>(url);
  }

  async getSavedView(id: number): Promise<SavedView> {
    return this.request<SavedView>(`/saved_views/${id}/`);
  }

  async createSavedView(data: Partial<SavedView>): Promise<SavedView> {
    return this.request<SavedView>("/saved_views/", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateSavedView(
    id: number,
    data: Partial<SavedView>
  ): Promise<SavedView> {
    return this.request<SavedView>(`/saved_views/${id}/`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteSavedView(id: number): Promise<void> {
    return this.request<void>(`/saved_views/${id}/`, {
      method: "DELETE",
    });
  }

  /**
   * A call whose answer is kept as bytes.
   * - Reads (the default, whatever the method: a bulk download is a POST) get
   *   `READ_DEADLINE_MS`; a call with `write: true` gets the client's deadline.
   * - `signal` (the MCP request's, for reads) ends the call early when the
   *   client gives up.
   * - `maxBytes` refuses an answer larger than that while it streams in
   *   (Content-Length may be absent); the error has `tooLarge: true`.
   */
  async requestRaw<T = ArrayBuffer>(
    path: string,
    options: RequestInit & { responseType?: ResponseType; write?: boolean; maxBytes?: number } = {}
  ): Promise<AxiosResponse<T>> {
    const url = `${this.baseUrl}/api${path}`;
    const method = (options.method as string) || "GET";
    const deadlineMs = options.write ? this.deadlineMs : READ_DEADLINE_MS;
    const deadline = AbortSignal.timeout(deadlineMs);
    try {
      const response = await client({
        url,
        method,
        headers: {
          Authorization: `Token ${this.token}`,
          "Content-Type": "application/json",
          Accept: "*/*",
          ...headersToObject(options.headers),
        },
        data: options.body,
        responseType: options.responseType ?? "arraybuffer",
        signal: options.signal ? AbortSignal.any([deadline, options.signal]) : deadline,
        ...(options.maxBytes !== undefined && { maxContentLength: options.maxBytes }),
      });
      return response as AxiosResponse<T>;
    } catch (error: unknown) {
      if (axios.isCancel(error)) {
        throw this.error(
          options.signal?.aborted
            ? `Cancelled: the client gave up on the request (${method} ${path}).`
            : `Paperless did not finish responding within ${deadlineMs / 1000}s (${method} ${path}).`
        );
      }
      if (axios.isAxiosError(error)) {
        // axios cuts the stream off as soon as it passes maxContentLength.
        if (options.maxBytes !== undefined && error.code === "ERR_BAD_RESPONSE" && error.message.includes("maxContentLength")) {
          throw this.error(`The answer is larger than ${options.maxBytes} bytes (${method} ${path}).`, { tooLarge: true });
        }
        const status = error.response?.status;
        throw this.error(`${error.message}${status ? ` (HTTP ${status})` : ""}`, { status, code: error.code });
      }
      throw error;
    }
  }

  async bulkEditObjects(
    objects: number[],
    objectType: string,
    operation: string,
    parameters: Record<string, unknown> = {}
  ): Promise<unknown> {
    return this.request("/bulk_edit_objects/", {
      method: "POST",
      body: JSON.stringify({
        objects,
        object_type: objectType,
        operation,
        ...parameters,
      }),
    });
  }
}
