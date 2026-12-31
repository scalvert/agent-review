/**
 * Reads a value the agent gives inside an XML tag in its output, by the rule
 * Sandcastle's `Output.string()` uses: the text inside the last complete
 * `<tag>…</tag>` pair, trimmed. Sandcastle's `output` option needs a run of a
 * single iteration and throws when the tag is missing, so a run of several
 * iterations, or one whose tag is optional, reads its tags here instead.
 * Sandcastle does not export its reader, so this one matches it.
 * @param output The agent's output, such as the run's `stdout`.
 * @param tag The tag's name, without angle brackets.
 * @returns The trimmed text inside the last pair, or undefined when the output
 *   holds no complete pair.
 */
export function lastTagContent(output: string, tag: string): string | undefined {
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;
  let content: string | undefined;
  let searchFrom = 0;
  for (;;) {
    const openIndex = output.indexOf(openTag, searchFrom);
    if (openIndex === -1) break;
    const contentStart = openIndex + openTag.length;
    const closeIndex = output.indexOf(closeTag, contentStart);
    if (closeIndex === -1) break;
    content = output.slice(contentStart, closeIndex);
    searchFrom = closeIndex + closeTag.length;
  }
  return content?.trim();
}
