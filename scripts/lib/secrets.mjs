/**
 * Credential detection for hook and MCP configuration.
 *
 * Structural rather than line-based: credentials hide in nested objects and in
 * positional argument arrays, neither of which a `"key": "value"` regex sees.
 */

const SECRETISH_KEY = /token|secret|password|passwd|api[_-]?key|credential|authorization/i;
// `--api-key <value>` in an args array is how most MCP servers actually take a key.
const SECRETISH_FLAG = /^--?[A-Za-z0-9-]*(?:token|secret|password|api[_-]?key|credential)/i;
const PLACEHOLDER = /^\$\{[^}]+\}$|^\$[A-Z_][A-Z0-9_]*$|^$/;
const NAME_WORD_BOUNDARY = /[_.\s-]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;
/** Words of a key name that say its number is a limit, a count or a setting, not a secret. */
const QUANTITY_WORDS = new Set([
  ...['max', 'min', 'limit', 'limits', 'size', 'budget', 'per', 'window'],
  ...['count', 'counts', 'num', 'length', 'retries', 'tokens'],
  ...['ttl', 'timeout', 'expire', 'expiry', 'expires', 'expiration', 'lifetime'],
  ...['interval', 'seconds', 'version', 'port'],
]);
/** Last words of a key name that say what it lists are names, not secrets. */
const NAMING_WORDS = new Set(['name', 'names', 'method', 'methods', 'type', 'types']);
const VARIABLE_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

// Vendor prefixes assembled from parts so this file carries no contiguous token
// for a secret scanner to flag. Shapes that are a credential wherever they appear.
const CREDENTIAL_SHAPE = new RegExp(
  [
    `${'s'}k-[A-Za-z0-9-]{8,}`,
    `${'g'}h[pousr]_[A-Za-z0-9]{16,}`,
    `${'A'}KIA[0-9A-Z]{12,}`,
    `${'x'}ox[abps]-[A-Za-z0-9-]{8,}`,
    `${'e'}yJ[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{8,}`,
  ].join('|'),
);

export function isPlaceholder(value) {
  return PLACEHOLDER.test(value.trim());
}

export function looksLikeCredential(value) {
  return CREDENTIAL_SHAPE.test(value);
}

function nameWords(key) {
  return key.split(NAME_WORD_BOUNDARY).map((word) => word.toLowerCase());
}

function namesQuantity(key) {
  return nameWords(key).some((word) => QUANTITY_WORDS.has(word));
}

/** Whether a string nested under `key` names a secret or a kind of one, like `API_KEY`. */
function isName(key, value) {
  if (NAMING_WORDS.has(nameWords(key).at(-1))) return true;
  return VARIABLE_NAME.test(value) && SECRETISH_KEY.test(value);
}

/** The value of `--flag=value`: all of it is text, so a number or a boolean is read back as one. */
function joinedValue(text) {
  if (text === 'true' || text === 'false') return text === 'true';
  return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : text;
}

/** Whether `value` under the secret-looking `key` is a literal the user should have supplied. */
function isLiteralSecret(key, value) {
  if (typeof value === 'number') return !namesQuantity(key);
  return typeof value === 'string' && !isPlaceholder(value);
}

/** Messages describing every literal credential in a parsed config object. */
export function findSecrets(config) {
  const problems = [];

  /**
   * Reports every literal held by the secret-looking `key`, however deep; `name` is how the
   * message calls it. An inner key that looks secret itself is left to `visit`.
   */
  const checkHeld = (key, name, value, nested = false) => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => checkHeld(key, `${name}[${i}]`, item, true));
    } else if (value && typeof value === 'object') {
      for (const [inner, item] of Object.entries(value)) {
        if (!SECRETISH_KEY.test(inner)) checkHeld(`${key}.${inner}`, `${name}.${inner}`, item, true);
      }
    } else if (isLiteralSecret(key, value)) {
      if (nested && typeof value === 'string' && isName(key, value)) return;
      problems.push(
        `${name} holds a literal value — use a \${VAR} placeholder and let the user supply it`,
      );
    }
  };

  const visit = (node, trail) => {
    if (typeof node === 'string') {
      if (looksLikeCredential(node)) problems.push(`${trail || 'value'} looks like a live credential`);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => {
        if (typeof item === 'string' && SECRETISH_FLAG.test(item)) {
          const [flag, ...joined] = item.split('=');
          const value = joined.length > 0 ? joinedValue(joined.join('=')) : node[i + 1];
          if (isLiteralSecret(flag, value)) {
            problems.push(`${trail}[${i}] passes "${flag}" a literal value — use a \${VAR} placeholder`);
          }
        }
        visit(item, `${trail}[${i}]`);
      });
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (SECRETISH_KEY.test(key)) checkHeld(key, `"${key}"`, value);
        visit(value, trail ? `${trail}.${key}` : key);
      }
    }
  };

  visit(config, '');
  return problems;
}
