/**
 * An Outlook item ID (message, attachment, folder) as one URL path segment, in the REST form Graph
 * takes. The EWS form, the ItemID= in an Outlook web link, has "/" and "+" where the REST form has
 * "-" and "_". Encoding alone isn't enough: Graph decodes %2F back to "/" before it splits the path,
 * and a call then 400s with "Resource not found for the segment". A REST-form ID goes out unchanged.
 *
 * Its own file so reader.ts, which must never import graph.ts (the send helpers), can share it.
 */
export function idSegment(id: string): string {
  return encodeURIComponent(id.replaceAll("/", "-").replaceAll("+", "_"));
}
