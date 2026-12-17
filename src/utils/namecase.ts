/**
 * Converts a string to namecase (title case)
 * Capitalizes the first letter of each word, lowercases the rest
 * Handles multiple spaces and trims whitespace
 *
 * Examples:
 * - "john doe" -> "John Doe"
 * - "MARY JANE SMITH" -> "Mary Jane Smith"
 * - "  alice   bob  " -> "Alice Bob"
 */
export function toNamecase(input: string | null | undefined): string {
  if (!input) {
    return '';
  }

  return input
    .trim()
    .split(/\s+/) // Split on one or more whitespace characters
    .map((word) => {
      if (word.length === 0) {
        return word;
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}
