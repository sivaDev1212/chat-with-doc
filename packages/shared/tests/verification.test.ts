import { describe, expect, it } from "vitest";
import { verifyClaimsDeterministic, type VerifiableChunk } from "../src/verification.js";

const CHUNK_A: VerifiableChunk = {
  chunkId: "11111111-1111-1111-1111-111111111111",
  documentId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  documentName: "contract.pdf",
  versionId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
  pageNumber: 2,
  content: "The annual license fee is $1,500.00 and termination requires 60 days written notice.",
  pageVerified: true
};

describe("verifyClaimsDeterministic", () => {
  const retrieved = new Map<string, VerifiableChunk>([[CHUNK_A.chunkId, CHUNK_A]]);

  it("accepts claims with retrieved chunkId, verbatim quote, and matching numbers", () => {
    const out = verifyClaimsDeterministic(
      [
        {
          text: "The annual license fee is $1500.",
          chunkIds: [CHUNK_A.chunkId],
          quote: "annual license fee is $1,500.00"
        }
      ],
      retrieved
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.matchedChunk.pageNumber).toBe(2);
  });

  it("drops claims citing unretrieved chunkIds, invented quotes, or numbers missing from quote", () => {
    const out = verifyClaimsDeterministic(
      [
        {
          text: "Fee is $1500.",
          chunkIds: ["99999999-9999-9999-9999-999999999999"],
          quote: "annual license fee is $1,500.00"
        },
        {
          text: "Termination requires 60 days notice.",
          chunkIds: [CHUNK_A.chunkId],
          quote: "This sentence was invented by the model"
        },
        {
          text: "Termination requires 30 days notice.",
          chunkIds: [CHUNK_A.chunkId],
          quote: "termination requires 60 days written notice"
        }
      ],
      retrieved
    );
    expect(out).toEqual([]);
  });
});
