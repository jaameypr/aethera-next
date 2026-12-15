/**
 * The header every answer of the panel's API carries (set by the middleware).
 * A page that has to tell the panel's own 403 or 404 from one of something on
 * the way reads it: a proxy or a firewall may answer JSON with an `error`
 * text too, but it does not add this header (#134).
 */
export const PANEL_ANSWER_HEADER = "x-aethera-panel";
export const PANEL_ANSWER_VALUE = "1";
