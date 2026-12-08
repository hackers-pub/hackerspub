import assert from "node:assert/strict";
import test from "node:test";
import { encodeNodeId } from "@hackerspub/models/node-id";
import { encodeGlobalID } from "@pothos/plugin-relay";

test("push node IDs match the Pothos Relay global IDs used by GraphQL", () => {
  const id = "01234567-89ab-7def-8123-456789abcdef";
  for (const type of ["Note", "Article", "Question", "Account"]) {
    assert.equal(encodeNodeId(type, id), encodeGlobalID(type, id));
  }
});
