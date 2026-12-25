export interface SecretRef {
  readonly $secret: string;
}

export interface FormNode {
  readonly secret?: boolean;
  readonly properties?: Readonly<Record<string, FormNode>>;
  readonly additionalProperties?: boolean | FormNode;
  readonly items?: FormNode;
  readonly prefixItems?: readonly FormNode[];
  readonly anyOf?: readonly FormNode[];
  readonly oneOf?: readonly FormNode[];
  readonly allOf?: readonly FormNode[];
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, FormNode>>;
}

export type Path = readonly (string | number)[];

type Fields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isRef = (value: unknown): value is SecretRef =>
  isObject(value) && Object.keys(value).length === 1 && typeof value['$secret'] === 'string';

function facesOf(node: FormNode, root: FormNode, seen = new Set<FormNode>()): FormNode[] {
  if (seen.has(node)) return [];
  seen.add(node);
  const name = node.$ref?.split('/').at(-1);
  const target = node.$ref === '#' ? root : name === undefined ? undefined : root.$defs?.[name];
  const others = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
  return [node, ...(target ? [target, ...others] : others).flatMap((inner) => facesOf(inner, root, seen))];
}

export interface Visitor {
  secret(value: unknown, path: Path): unknown;
  plain?(value: unknown, path: Path): unknown;
}

export function mapForm(form: FormNode | null, value: unknown, visitor: Visitor): unknown {
  const root = form ?? {};
  const visit = (nodes: readonly FormNode[], part: unknown, path: Path): unknown => {
    const faces = nodes.flatMap((node) => facesOf(node, root));
    if (faces.some(({ secret }) => secret === true)) return visitor.secret(part, path);
    if (Array.isArray(part)) {
      return part.map((item: unknown, index) => {
        const inner = faces.flatMap(({ items, prefixItems }) => prefixItems?.[index] ?? items ?? []);
        return visit(inner, item, [...path, index]);
      });
    }
    if (isObject(part) && !isRef(part)) {
      return Object.fromEntries(
        Object.entries(part).map(([key, item]) => {
          const inner = faces.flatMap(({ properties, additionalProperties: rest }) => {
            const known = properties && Object.hasOwn(properties, key) ? properties[key] : undefined;
            return known ?? (typeof rest === 'object' ? rest : []);
          });
          return [key, visit(inner, item, [...path, key])];
        }),
      );
    }
    return visitor.plain ? visitor.plain(part, path) : part;
  };
  return visit([root], value, []);
}

export function refsIn(value: unknown): string[] {
  if (isRef(value)) return [value.$secret];
  if (Array.isArray(value)) return value.flatMap(refsIn);
  return isObject(value) ? Object.values(value).flatMap(refsIn) : [];
}

export function fillRefs(value: unknown, find: (id: string) => string | undefined): unknown {
  if (isRef(value)) return find(value.$secret) ?? '';
  if (Array.isArray(value)) return value.map((item) => fillRefs(item, find));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillRefs(item, find)]));
}
