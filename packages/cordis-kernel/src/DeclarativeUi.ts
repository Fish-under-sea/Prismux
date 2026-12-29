import {
  assertDeclarativeUiIdentifier,
  DECLARATIVE_UI_PROTOTYPE_POLLUTION_KEYS,
  DECLARATIVE_UI_SAFE_KEY_PATTERN,
  DeclarativeUiValidationError,
  normalizeAtomPersistScope,
  type DeclarativeAtomDefinition,
  type DeclarativeAtomMigrator,
  type DeclarativeAtomValue,
  type DeclarativeStoredAtomEnvelope,
} from "@prismux/protocol";

export {
  assertJsonSafeProps,
  DECLARATIVE_UI_MODE,
  DECLARATIVE_UI_NODE_TYPES,
  DECLARATIVE_UI_SCHEMA_VERSION,
  DEFAULT_DECLARATIVE_UI_MAX_DEPTH,
  DEFAULT_DECLARATIVE_UI_MAX_LABEL_LENGTH,
  DEFAULT_DECLARATIVE_UI_MAX_NODES,
  DEFAULT_DECLARATIVE_UI_MAX_PROPS_DEPTH,
  DEFAULT_DECLARATIVE_UI_MAX_PROPS_PER_NODE,
  DEFAULT_DECLARATIVE_UI_MAX_TEXT_LENGTH,
  DEFAULT_DECLARATIVE_UI_MAX_TREE_BYTES,
  DeclarativeUiValidationError,
  HARD_DECLARATIVE_UI_MAX_DEPTH,
  HARD_DECLARATIVE_UI_MAX_NODES,
  HARD_DECLARATIVE_UI_MAX_TREE_BYTES,
  isDeclarativePanelSpecLike,
  normalizeAtomPersistScope,
  validateDeclarativePanelSpec,
  validateDeclarativeUiTree,
  type DeclarativeActionDefinition,
  type DeclarativeActionInvocation,
  type DeclarativeAtomDefinition,
  type DeclarativeAtomMigrator,
  type DeclarativeAtomPersistScope,
  type DeclarativeAtomStorage,
  type DeclarativeAtomType,
  type DeclarativeAtomValue,
  type DeclarativeBadgeNode,
  type DeclarativeButtonNode,
  type DeclarativeCardNode,
  type DeclarativeInputNode,
  type DeclarativePanelHandlers,
  type DeclarativeStackNode,
  type DeclarativeStoredAtomEnvelope,
  type DeclarativeSwitchNode,
  type DeclarativeTableCellValue,
  type DeclarativeTableColumn,
  type DeclarativeTableNode,
  type DeclarativeTableRow,
  type DeclarativeTextNode,
  type DeclarativeUiNode,
  type DeclarativeUiNodeType,
  type DeclarativeUiPanelSpec,
  type DeclarativeUiValidationErrorCode,
  type JsonSafePrimitive,
  type JsonSafeRecord,
  type JsonSafeValue,
  type ValidateDeclarativeUiOptions,
} from "@prismux/protocol";

export type DeclarativeAtomListener = (value: DeclarativeAtomValue) => void;
export type DeclarativeAtomAnyListener = (
  key: string,
  value: DeclarativeAtomValue,
  snapshot: Readonly<Record<string, DeclarativeAtomValue>>,
) => void;

/**
 * Lightweight, disposable reactive atom store for a declarative UI panel.
 */
export class DeclarativeAtomStore {
  private readonly definitions = new Map<string, DeclarativeAtomDefinition>();
  private readonly values = new Map<string, DeclarativeAtomValue>();
  private readonly keyListeners = new Map<string, Set<DeclarativeAtomListener>>();
  private readonly anyListeners = new Set<DeclarativeAtomAnyListener>();
  private readonly persistCallback?: (
    persisted: Readonly<Record<string, DeclarativeAtomValue>>,
  ) => void;
  private disposed = false;

  constructor(
    definitions?: readonly DeclarativeAtomDefinition[],
    initialPersisted?: Readonly<
      Record<string, DeclarativeAtomValue | DeclarativeStoredAtomEnvelope>
    >,
    persistCallback?: (persisted: Readonly<Record<string, DeclarativeAtomValue>>) => void,
    migrator?: DeclarativeAtomMigrator,
  ) {
    this.persistCallback = persistCallback;
    for (const def of definitions ?? []) {
      this.definitions.set(def.key, def);
      const scope = normalizeAtomPersistScope(def.persist);
      const targetVersion = def.version ?? 0;
      const rawStored = scope !== "memory" ? initialPersisted?.[def.key] : undefined;
      let resolved: DeclarativeAtomValue | undefined;
      if (
        rawStored !== undefined &&
        rawStored !== null &&
        typeof rawStored === "object" &&
        "version" in rawStored &&
        "value" in rawStored &&
        typeof rawStored.version === "number"
      ) {
        if (rawStored.version === targetVersion) {
          resolved = rawStored.value;
        } else if (migrator) {
          resolved = migrator(def.key, rawStored.value, rawStored.version, targetVersion);
        }
      } else if (rawStored !== undefined && targetVersion === 0) {
        resolved = rawStored as DeclarativeAtomValue;
      } else if (rawStored !== undefined && migrator) {
        resolved = migrator(def.key, rawStored, 0, targetVersion);
      }

      if (resolved !== undefined && this.matchesDefinition(def, resolved)) {
        this.values.set(def.key, resolved);
      } else {
        this.values.set(def.key, def.defaultValue);
      }
    }
    if (definitions === undefined && initialPersisted !== undefined) {
      for (const [key, rawVal] of Object.entries(initialPersisted)) {
        const val =
          rawVal !== null && typeof rawVal === "object" && "value" in rawVal
            ? rawVal.value
            : rawVal;
        if (
          DECLARATIVE_UI_SAFE_KEY_PATTERN.test(key) &&
          !DECLARATIVE_UI_PROTOTYPE_POLLUTION_KEYS.has(key) &&
          this.isJsonSafeAtomValue(val)
        ) {
          this.values.set(key, val);
        }
      }
    }
  }

  private matchesDefinition(def: DeclarativeAtomDefinition, value: DeclarativeAtomValue): boolean {
    if (def.type === "string") return typeof value === "string";
    if (def.type === "boolean") return typeof value === "boolean";
    return typeof value === "number" && Number.isFinite(value);
  }

  private isJsonSafeAtomValue(value: unknown): value is DeclarativeAtomValue {
    return (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    );
  }

  get(key: string): DeclarativeAtomValue | undefined {
    return this.values.get(key);
  }

  getSnapshot(): Record<string, DeclarativeAtomValue> {
    const out: Record<string, DeclarativeAtomValue> = {};
    for (const [k, v] of this.values.entries()) {
      out[k] = v;
    }
    return out;
  }

  getSubscriptionCount(): number {
    let total = this.anyListeners.size;
    for (const set of this.keyListeners.values()) {
      total += set.size;
    }
    return total;
  }

  set(key: string, value: DeclarativeAtomValue): void {
    if (this.disposed) {
      throw new Error("Cannot mutate atoms of a disposed declarative panel store.");
    }
    assertDeclarativeUiIdentifier(
      key,
      DECLARATIVE_UI_SAFE_KEY_PATTERN,
      "$.atomKey",
      "INVALID_ATOM_DEFINITION",
    );
    if (!this.isJsonSafeAtomValue(value)) {
      throw new DeclarativeUiValidationError(
        "NON_JSON_SAFE_VALUE",
        `Atom "${key}" value must be string | number | boolean | null.`,
        `$.atoms.${key}`,
      );
    }

    const def = this.definitions.get(key);
    if (this.definitions.size > 0) {
      if (!def) {
        throw new DeclarativeUiValidationError(
          "INVALID_ATOM_DEFINITION",
          `Atom "${key}" is not declared in this panel.`,
          `$.atoms.${key}`,
        );
      }
      if (!this.matchesDefinition(def, value)) {
        throw new DeclarativeUiValidationError(
          "INVALID_ATOM_DEFINITION",
          `Atom "${key}" expects type "${def.type}".`,
          `$.atoms.${key}`,
        );
      }
    }

    const prev = this.values.get(key);
    if (prev === value) {
      return;
    }
    this.values.set(key, value);

    if (this.persistCallback) {
      const persisted: Record<string, DeclarativeAtomValue> = {};
      for (const [atomKey, atomVal] of this.values.entries()) {
        const atomDef = this.definitions.get(atomKey);
        if (!atomDef || normalizeAtomPersistScope(atomDef.persist) !== "memory") {
          persisted[atomKey] = atomVal;
        }
      }
      this.persistCallback(persisted);
    }

    const snapshot = this.getSnapshot();
    const listeners = this.keyListeners.get(key);
    if (listeners) {
      // 监听器可能在回调期间取消或新增订阅，本轮只通知派发前的快照。
      for (const listener of Array.from(listeners)) {
        listener(value);
      }
    }
    for (const listener of Array.from(this.anyListeners)) {
      listener(key, value, snapshot);
    }
  }

  subscribe(key: string, listener: DeclarativeAtomListener): () => void {
    if (this.disposed) {
      throw new Error("Cannot subscribe to a disposed declarative panel store.");
    }
    assertDeclarativeUiIdentifier(
      key,
      DECLARATIVE_UI_SAFE_KEY_PATTERN,
      "$.atomKey",
      "INVALID_ATOM_DEFINITION",
    );
    let set = this.keyListeners.get(key);
    if (!set) {
      set = new Set();
      this.keyListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.keyListeners.get(key);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.keyListeners.delete(key);
        }
      }
    };
  }

  subscribeAll(listener: DeclarativeAtomAnyListener): () => void {
    if (this.disposed) {
      throw new Error("Cannot subscribe to a disposed declarative panel store.");
    }
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.keyListeners.clear();
    this.anyListeners.clear();
    this.values.clear();
  }
}
