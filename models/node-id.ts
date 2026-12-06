import { Buffer } from "node:buffer";

export function encodeNodeId(type: string, id: string): string {
  return Buffer.from(`${type}:${id}`).toString("base64");
}
