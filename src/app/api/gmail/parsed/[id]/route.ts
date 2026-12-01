import { after, NextRequest, NextResponse } from "next/server";
import { requireApiUser } from "@/lib/api-auth";
import { validate, ParsedTransactionPatchSchema } from "@/lib/validation";
import { reviewParsedTransaction } from "@/lib/gmail/review";

// PATCH /api/gmail/parsed/[id]: approve, settle or reject one pending
// import. The rules live in src/lib/gmail/review.ts.
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await requireApiUser();
  if (!user.ok) return user.response;
  const { id } = await params;
  const parsed = validate(ParsedTransactionPatchSchema, await req.json());
  if (!parsed.ok) return parsed.response;
  const result = await reviewParsedTransaction(user.id, id, parsed.data, fn => after(fn));
  return NextResponse.json(result.json, { status: result.status });
}
