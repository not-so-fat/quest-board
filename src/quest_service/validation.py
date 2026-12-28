"""Minimal JSON Schema validator (stdlib only).

Supports the subset used by quest-service.openapi.json and
agent-result-1.schema.json: $ref (local), type, enum, const, required,
properties, additionalProperties, pattern, minLength/maxLength, minimum,
minItems/maxItems, items, allOf/anyOf/oneOf, format date/date-time.
Errors carry a schema path such as ``/title``.
"""
import re
from datetime import datetime


class SchemaError:
    def __init__(self, path, message):
        self.path = path or "/"
        self.message = message

    def __str__(self):
        return f"{self.path}: {self.message}"


class Validator:
    def __init__(self, root):
        self.root = root or {}

    def _ref(self, ref):
        if not ref.startswith("#/"):
            raise ValueError(f"unsupported ref {ref}")
        node = self.root
        for part in ref[2:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            node = node[part]
        return node

    def validate(self, instance, schema, path=""):
        errors = []
        if schema is True or schema is None:
            return errors
        if schema is False:
            return [SchemaError(path, "value not allowed")]
        if "$ref" in schema:
            merged = dict(schema)
            target = self._ref(merged.pop("$ref"))
            combined = dict(target)
            combined.update(merged)
            return self.validate(instance, combined, path)
        if "allOf" in schema:
            for sub in schema["allOf"]:
                errors += self.validate(instance, sub, path)
        if "anyOf" in schema:
            if not any(not self.validate(instance, s, path) for s in schema["anyOf"]):
                errors.append(SchemaError(path, "matches none of anyOf"))
        if "oneOf" in schema:
            ok = sum(1 for s in schema["oneOf"] if not self.validate(instance, s, path))
            if ok != 1:
                errors.append(SchemaError(path, f"matches {ok} of oneOf, want 1"))
        if "const" in schema and instance != schema["const"]:
            errors.append(SchemaError(path, f"must equal {schema['const']!r}"))
        if "enum" in schema and instance not in schema["enum"]:
            errors.append(SchemaError(path, f"{instance!r} not in {schema['enum']!r}"))
        expected = schema.get("type")
        if expected is not None:
            types = expected if isinstance(expected, list) else [expected]
            if not any(self._type_ok(instance, t) for t in types):
                errors.append(SchemaError(
                    path, f"expected type {'|'.join(types)}, got {type(instance).__name__}"))
                return errors
        if isinstance(instance, str):
            if "pattern" in schema and not re.search(schema["pattern"], instance):
                errors.append(SchemaError(path, f"{instance!r} does not match {schema['pattern']}"))
            if "minLength" in schema and len(instance) < schema["minLength"]:
                errors.append(SchemaError(path, "shorter than minLength"))
            if "maxLength" in schema and len(instance) > schema["maxLength"]:
                errors.append(SchemaError(path, "longer than maxLength"))
            fmt = schema.get("format")
            if fmt == "date":
                try:
                    datetime.strptime(instance, "%Y-%m-%d")
                except ValueError:
                    errors.append(SchemaError(path, "not a YYYY-MM-DD date"))
            elif fmt == "date-time":
                try:
                    datetime.fromisoformat(instance.replace("Z", "+00:00"))
                except ValueError:
                    errors.append(SchemaError(path, "not an ISO date-time"))
        if isinstance(instance, (int, float)) and not isinstance(instance, bool):
            if "minimum" in schema and instance < schema["minimum"]:
                errors.append(SchemaError(path, "below minimum"))
        if isinstance(instance, list):
            if "minItems" in schema and len(instance) < schema["minItems"]:
                errors.append(SchemaError(path, "fewer than minItems"))
            if "maxItems" in schema and len(instance) > schema["maxItems"]:
                errors.append(SchemaError(path, "more than maxItems"))
            item_schema = schema.get("items")
            if item_schema is not None:
                for i, item in enumerate(instance):
                    errors += self.validate(item, item_schema, f"{path}/{i}")
        if isinstance(instance, dict):
            for key in schema.get("required", []):
                if key not in instance:
                    errors.append(SchemaError(f"{path}/{key}", "required field missing"))
            props = schema.get("properties", {})
            for key, value in instance.items():
                if key in props:
                    errors += self.validate(value, props[key], f"{path}/{key}")
                else:
                    addl = schema.get("additionalProperties", True)
                    if addl is False:
                        errors.append(SchemaError(f"{path}/{key}", "additional property not allowed"))
                    elif isinstance(addl, dict):
                        errors += self.validate(value, addl, f"{path}/{key}")
        return errors

    @staticmethod
    def _type_ok(instance, t):
        if t == "null":
            return instance is None
        if t == "boolean":
            return isinstance(instance, bool)
        if t == "integer":
            return isinstance(instance, int) and not isinstance(instance, bool)
        if t == "number":
            return isinstance(instance, (int, float)) and not isinstance(instance, bool)
        if t == "string":
            return isinstance(instance, str)
        if t == "array":
            return isinstance(instance, list)
        if t == "object":
            return isinstance(instance, dict)
        return True
