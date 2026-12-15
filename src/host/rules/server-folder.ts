/**
 * A remove in the file manager names a file or a folder inside a server's
 * folder, never the folder itself ("", ".", "config/.."): that remove would
 * take the whole server, its world included, with it. Refused by the host,
 * and by the panel before it asks one (a runner of before removes it).
 */
export const SERVER_FOLDER_ITSELF = "SERVER_FOLDER_ITSELF";
export const SERVER_FOLDER_ITSELF_TEXT = "The server's folder itself cannot be removed; remove what is in it";
