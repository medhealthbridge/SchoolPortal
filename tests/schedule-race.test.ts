import "../src/db/load-env";
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db";
import { timetableSlots } from "@/db/schema";
import { dropSchool, makeSchool } from "./helpers";

const made: string[] = [];
let current: { school: unknown; session: unknown } | null = null;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/guard", () => ({ requirePermission: async () => current }));

afterAll(async () => {
  for (const id of made) await dropSchool(id);
});

/**
 * Saving a class reads the hour, finds it free, then writes. Two people doing
 * that at the same moment each read a free hour and each take it, leaving a
 * teacher in two classes at once. Separate web instances have separate
 * connection pools, so one process cannot reproduce it: what keeps them apart
 * is the lock the save takes on the school's schedule, and that is what this
 * checks. Hold the lock from outside and the save must wait for it.
 */
describe("two people building the schedule at once", () => {
  it("waits for whoever is already saving, rather than reading a stale free hour", async () => {
    const t = await makeSchool();
    made.push(t.school.id);
    current = {
      school: t.school,
      session: { userId: t.teacher.id, name: "Registrar", roles: ["registrar"], schoolId: t.school.id },
    };
    const { saveClass } = await import("@/app/s/(app)/schedule/actions");

    const form = new FormData();
    form.set("sectionId", t.section.id);
    form.set("subjectId", t.subject.id);
    form.set("teacherUserId", t.teacher.id);
    form.set("weekday", "6");
    form.set("startsAt", "05:00");
    form.set("endsAt", "06:00");

    // Stand in for the other person's half-finished save.
    const other = postgres(process.env.APP_DATABASE_URL!, { max: 1 });
    let released = false;
    let acquired: () => void;
    const held = new Promise<void>((r) => (acquired = r));
    const holding = other.begin(async (c) => {
      await c`select pg_advisory_xact_lock(hashtextextended(${`schedule:${t.school.id}`}, 0))`;
      acquired();
      await new Promise((r) => setTimeout(r, 600));
      released = true;
    });

    // Only start the save once the other one is provably holding the lock,
    // or the save could take it first and prove nothing.
    await held;

    const saved = saveClass(null, form).then((r) => {
      // If the save did not wait for the lock, it finished while it was held.
      expect(released, "the save went ahead while another was mid-flight").toBe(true);
      return r;
    });

    const [, outcome] = await Promise.all([holding, saved]);
    await other.end();
    expect(outcome?.ok).toBeTruthy();

    const rows = await withTenant(t.school.id, (tx) =>
      tx
        .select()
        .from(timetableSlots)
        .where(
          and(
            eq(timetableSlots.schoolId, t.school.id),
            eq(timetableSlots.weekday, 6),
            eq(timetableSlots.teacherUserId, t.teacher.id),
          ),
        ),
    );
    expect(rows).toHaveLength(1);
  });
});
