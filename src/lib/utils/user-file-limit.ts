/**
 * The most a file of the directory upload (POST /api/files) may have. The
 * file comes in one request, and Next passes on only the first 10 MiB of a
 * request body (it ends the stream there without a word), so the file, its
 * name and the form around it must fit under that. A larger file has to be
 * sent in pieces (upload-chunked), as the server uploads are.
 */
export const USER_FILE_MAX_BYTES = 9 * 1024 * 1024;

/** What Next passes on of a request body: more is cut off, whatever its headers say. */
export const BODY_PASSED_ON_BYTES = 10 * 1024 * 1024;
