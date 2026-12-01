const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'items',
  'enum',
  'anyOf',
  'oneOf'
]);

const CONSTRAINT_KEYS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'const',
  'default'
];

function resolveRef(ref, rootSchema, seenRefs) {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || seenRefs.has(ref)) {
    return null;
  }
  const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = rootSchema;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return null;
    cur = cur[part];
  }
  return cur && typeof cur === 'object' ? cur : null;
}

/**
 * Strictly sanitizes a JSON Schema object for Google Gemini:
 * - Inlines local $ref definitions from root $defs/definitions
 * - Appends unsupported constraints to description text
 * - Keeps only Gemini-supported schema keys
 */
export function sanitizeSchemaStrict(node, rootSchema = node, seenRefs = new Set()) {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeSchemaStrict(item, rootSchema, seenRefs));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }

  let source = node;
  if (typeof node.$ref === 'string') {
    const resolved = resolveRef(node.$ref, rootSchema, seenRefs);
    if (resolved) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(node.$ref);
      source = { ...resolved, ...node };
      delete source.$ref;
      return sanitizeSchemaStrict(source, rootSchema, nextSeen);
    }
  }

  const out = {};
  const constraintNotes = [];

  for (const ck of CONSTRAINT_KEYS) {
    if (source[ck] !== undefined) {
      const val = typeof source[ck] === 'object' ? JSON.stringify(source[ck]) : String(source[ck]);
      constraintNotes.push(`${ck}: ${val}`);
    }
  }

  for (const key of Object.keys(source)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) continue;

    if (key === 'type') {
      if (Array.isArray(source.type)) {
        const nonNull = source.type.find((t) => t !== 'null');
        out.type = nonNull || 'string';
      } else if (typeof source.type === 'string') {
        out.type = source.type;
      }
      continue;
    }

    if (key === 'properties' && source.properties && typeof source.properties === 'object' && !Array.isArray(source.properties)) {
      const cleanProps = {};
      for (const [propName, propSchema] of Object.entries(source.properties)) {
        cleanProps[propName] = sanitizeSchemaStrict(propSchema, rootSchema, seenRefs);
      }
      out.properties = cleanProps;
      continue;
    }

    if (key === 'items') {
      out.items = sanitizeSchemaStrict(source.items, rootSchema, seenRefs);
      continue;
    }

    if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(source[key])) {
      out[key] = source[key].map((item) => sanitizeSchemaStrict(item, rootSchema, seenRefs));
      continue;
    }

    if (key === 'enum' && Array.isArray(source.enum)) {
      out.enum = source.enum;
      continue;
    }

    if (key === 'description' && typeof source.description === 'string') {
      out.description = source.description;
      continue;
    }

    if (key === 'required' && Array.isArray(source.required)) {
      out.required = source.required.filter((r) => typeof r === 'string');
    }
  }

  if (constraintNotes.length > 0) {
    const suffix = `(${constraintNotes.join(', ')})`;
    out.description = out.description ? `${out.description} ${suffix}` : suffix;
  }

  if (out.type === 'object' && !out.properties) {
    out.properties = {};
  }

  if (Array.isArray(out.required)) {
    if (out.properties && typeof out.properties === 'object') {
      out.required = out.required.filter((r) => Object.prototype.hasOwnProperty.call(out.properties, r));
    } else {
      out.required = [];
    }
    if (out.required.length === 0) {
      delete out.required;
    }
  }

  return out;
}
