// Rules-Tests gegen den Firestore-Emulator. Zu starten über
// `bun run test:rules`, das den Emulator drumherum hochfährt.
//
// Der Änderungsverlauf ist die Quelle für Push-Benachrichtigungen. Diese Tests
// decken beide Richtungen ab: dass niemand Vorgänge erfinden kann, und dass die
// dafür nötige Verschärfung den normalen Schreibpfad nicht bricht.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, onSnapshot, query, where, setDoc, updateDoc, writeBatch, deleteDoc, serverTimestamp } from "firebase/firestore";

const BEZIRK = "gjb-test";
const ADMIN = "admin-uid";
const MEMBER = "member-uid";
const OTHER_MEMBER = "other-member-uid";
// Admin eines fremden Bezirks – für die Mandanten-Grenzen.
const FOREIGN_BEZIRK = "gjb-fremd";
const FOREIGN_ADMIN = "foreign-admin-uid";

const entryPath = (id) => `jagdbezirke/${BEZIRK}/eintraege/${id}`;
const historyPath = (entryId, historyId) =>
  `jagdbezirke/${BEZIRK}/eintraege/${entryId}/history/${historyId}`;

const validEntry = (overrides = {}) => ({
  datum: "2026-07-18",
  wildart: "Schwarzwild",
  userId: MEMBER,
  jagdbezirkId: BEZIRK,
  jaegerId: "member-jaeger",
  status: "pending",
  ...overrides,
});

const historyDoc = (action, changedByUid) => ({
  timestamp: serverTimestamp(),
  changedByUid,
  changedByName: "Test",
  action,
});

let testEnv;

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "streckenliste-rules-test",
    firestore: {
      rules: readFileSync("firestore.rules", "utf8"),
      host: "127.0.0.1",
      port: 8080,
    },
  });

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", ADMIN), {
      role: "admin",
      jagdbezirkId: BEZIRK,
      displayName: "Admin",
    });
    await setDoc(doc(db, "users", MEMBER), {
      role: "user",
      jagdbezirkId: BEZIRK,
      displayName: "Member",
    });
    await setDoc(doc(db, "users", OTHER_MEMBER), {
      role: "user",
      jagdbezirkId: BEZIRK,
      displayName: "Other",
    });
    await setDoc(doc(db, "users", FOREIGN_ADMIN), {
      role: "admin",
      jagdbezirkId: FOREIGN_BEZIRK,
      displayName: "Foreign Admin",
    });
    await setDoc(doc(db, `jagdbezirke/${BEZIRK}/userAssignments`, MEMBER), {
      userId: MEMBER,
      jaegerId: "member-jaeger",
    });
    await setDoc(doc(db, `jagdbezirke/${BEZIRK}/userAssignments`, OTHER_MEMBER), {
      userId: OTHER_MEMBER,
      jaegerId: "other-jaeger",
    });
    // Bestehender Eintrag des Members und einer eines fremden Jägers.
    await setDoc(doc(db, entryPath("own-entry")), validEntry({ status: "approved" }));
    await setDoc(
      doc(db, entryPath("foreign-entry")),
      validEntry({ jaegerId: "other-jaeger", userId: OTHER_MEMBER, status: "approved" })
    );
  });
});

test.after(async () => {
  await testEnv?.cleanup();
});

test("Member liest nur Abschüsse des zugewiesenen Jägers, unabhängig von Erfasser und Status", async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const status of ["pending", "approved", "rejected"]) {
      await setDoc(doc(db, entryPath(`assigned-${status}`)), validEntry({ userId: ADMIN, status }));
    }
    await setDoc(doc(db, entryPath("recorded-for-other")), validEntry({ userId: MEMBER, jaegerId: "other-jaeger" }));
  });
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  for (const status of ["pending", "approved", "rejected"]) {
    await assertSucceeds(getDoc(doc(db, entryPath(`assigned-${status}`))));
  }
  await assertFails(getDoc(doc(db, entryPath("foreign-entry"))));
  await assertFails(getDoc(doc(db, entryPath("recorded-for-other"))));
  await assertFails(getDocs(query(collection(db, `jagdbezirke/${BEZIRK}/eintraege`), where("userId", "==", MEMBER))));
});

test("Listenabfrage und Echtzeit-Listener liefern zugeordnete Abschüsse", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  const q = query(collection(db, `jagdbezirke/${BEZIRK}/eintraege`), where("jaegerId", "==", "member-jaeger"));
  const snapshot = await assertSucceeds(getDocs(q));
  assert.ok(snapshot.docs.some((entry) => entry.id === "assigned-approved"));
  assert.ok(snapshot.docs.every((entry) => entry.data().jaegerId === "member-jaeger"));
  const live = await assertSucceeds(new Promise((resolve, reject) => {
    const unsubscribe = onSnapshot(q, (result) => { unsubscribe(); resolve(result); }, reject);
  }));
  assert.ok(live.docs.some((entry) => entry.id === "assigned-approved"));
});

test("Member darf einen vom Admin erfassten eigenen Abschuss bearbeiten und protokollieren", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  const batch = writeBatch(db);
  batch.update(doc(db, entryPath("assigned-pending")), { gewicht: "35" });
  batch.set(doc(db, historyPath("assigned-pending", "member-update")), historyDoc("updated", MEMBER));
  await assertSucceeds(batch.commit());
});

test("Mehrere Nutzer mit demselben Jägerprofil sehen dieselben zugeordneten Abschüsse", async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", "shared"), { role: "user", jagdbezirkId: BEZIRK });
    await setDoc(doc(db, `jagdbezirke/${BEZIRK}/userAssignments`, "shared"), { jaegerId: "member-jaeger" });
  });
  const db = testEnv.authenticatedContext("shared").firestore();
  await assertSucceeds(getDoc(doc(db, entryPath("assigned-approved"))));
  await assertFails(getDoc(doc(db, entryPath("foreign-entry"))));
});

test("Member darf selbst erfassten Abschuss eines anderen Jägers nicht ändern, löschen oder protokollieren", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(updateDoc(doc(db, entryPath("recorded-for-other")), { gewicht: "21", jaegerId: "member-jaeger" }));
  await assertFails(deleteDoc(doc(db, entryPath("recorded-for-other"))));
  await assertFails(setDoc(doc(db, historyPath("recorded-for-other", "forged")), historyDoc("updated", MEMBER)));
});

test("Zuordnung hat Vorrang, Altzuordnung greift nur ohne Assignment und leere Zuordnung nie", async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "users", "legacy"), { role: "user", jagdbezirkId: BEZIRK, jaegerId: "member-jaeger" });
    await setDoc(doc(db, "users", "unassigned"), { role: "user", jagdbezirkId: BEZIRK, jaegerId: "member-jaeger" });
    await setDoc(doc(db, `jagdbezirke/${BEZIRK}/userAssignments`, "unassigned"), { jaegerId: "" });
    await setDoc(doc(db, entryPath("empty-hunter")), validEntry({ jaegerId: "", userId: "unassigned" }));
    const noHunter = validEntry({ userId: "unassigned" });
    delete noHunter.jaegerId;
    await setDoc(doc(db, entryPath("missing-hunter")), noHunter);
  });
  const legacy = testEnv.authenticatedContext("legacy").firestore();
  await assertSucceeds(getDoc(doc(legacy, entryPath("assigned-approved"))));
  await assertSucceeds(getDocs(query(collection(legacy, `jagdbezirke/${BEZIRK}/eintraege`), where("jaegerId", "==", "member-jaeger"))));
  const unassigned = testEnv.authenticatedContext("unassigned").firestore();
  await assertFails(getDoc(doc(unassigned, entryPath("assigned-approved"))));
  await assertFails(getDoc(doc(unassigned, entryPath("empty-hunter"))));
  await assertFails(getDoc(doc(unassigned, entryPath("missing-hunter"))));
  await assertFails(deleteDoc(doc(unassigned, entryPath("empty-hunter"))));
});

test("Admins lesen eigenen Bezirk; frühere Erfasser und fremde Bezirke erhalten keinen Zugriff", async () => {
  const admin = testEnv.authenticatedContext(ADMIN).firestore();
  await assertSucceeds(getDocs(collection(admin, `jagdbezirke/${BEZIRK}/eintraege`)));
  const foreign = testEnv.authenticatedContext(FOREIGN_ADMIN).firestore();
  await assertFails(getDoc(doc(foreign, entryPath("assigned-approved"))));
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), `jagdbezirke/${FOREIGN_BEZIRK}/eintraege/old`), validEntry({ userId: MEMBER, jagdbezirkId: FOREIGN_BEZIRK }));
  });
  const member = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(getDoc(doc(member, `jagdbezirke/${FOREIGN_BEZIRK}/eintraege/old`)));
});

// Der wichtigste Test: die Verschärfung darf den normalen Schreibpfad nicht
// brechen. Eintrag und History gehen im selben Batch raus, der Eintrag
// existiert im committeten Stand also noch nicht.
test("Member darf Eintrag und History im selben Batch anlegen", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  const batch = writeBatch(db);
  batch.set(doc(db, entryPath("fresh-entry")), validEntry());
  batch.set(doc(db, historyPath("fresh-entry", "h1")), historyDoc("created", MEMBER));
  await assertSucceeds(batch.commit());
});

test("Member darf eigenen Eintrag bearbeiten und protokollieren", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  const batch = writeBatch(db);
  batch.update(doc(db, entryPath("own-entry")), { gewicht: "42", status: "pending" });
  batch.set(doc(db, historyPath("own-entry", "h-update")), historyDoc("updated", MEMBER));
  await assertSucceeds(batch.commit());
});

test("Member darf eigenen Eintrag löschen und protokollieren", async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), entryPath("to-delete")), validEntry());
  });
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  const batch = writeBatch(db);
  batch.set(doc(db, historyPath("to-delete", "h-del")), historyDoc("deleted", MEMBER));
  batch.delete(doc(db, entryPath("to-delete")));
  await assertSucceeds(batch.commit());
});

// Die Lücke aus dem zweiten Review: ein eigenständiges created-Dokument unter
// einem bestehenden eigenen Eintrag. Der Trigger hätte das als neuen
// Freigabevorgang gewertet und Admins auf jeder Stufe benachrichtigt – beliebig
// oft wiederholbar, ohne den Eintrag anzufassen.
test("Member darf keine Anlage unter einem bestehenden Eintrag behaupten", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "forged-created")), historyDoc("created", MEMBER))
  );
});

test("Member darf keine Löschung ohne Eintrag behaupten", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("gibt-es-nicht", "forged-delete")), historyDoc("deleted", MEMBER))
  );
});

test("Member darf keine Bearbeitung ohne Eintrag behaupten", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("gibt-es-nicht", "forged-update")), historyDoc("updated", MEMBER))
  );
});

// Ab hier die eigentliche Lücke aus dem Review.
test("Member darf keine Ablehnung erfinden", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "forged-reject")), historyDoc("rejected", MEMBER))
  );
});

test("Member darf keine Freigabe oder Zurücksetzung erfinden", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "forged-approve")), historyDoc("approved", MEMBER))
  );
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "forged-reset")), historyDoc("reset_to_pending", MEMBER))
  );
});

test("Member darf nichts am Eintrag eines fremden Jägers protokollieren", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("foreign-entry", "forged-foreign")), historyDoc("updated", MEMBER))
  );
});

test("niemand darf im Namen eines anderen protokollieren", async () => {
  const db = testEnv.authenticatedContext(MEMBER).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "impersonated")), historyDoc("updated", ADMIN))
  );
});

test("Admin darf Statuswechsel protokollieren", async () => {
  const db = testEnv.authenticatedContext(ADMIN).firestore();
  await assertSucceeds(
    setDoc(doc(db, historyPath("own-entry", "admin-reject")), historyDoc("rejected", ADMIN))
  );
});

test("Admin darf auch an fremden Einträgen protokollieren", async () => {
  const db = testEnv.authenticatedContext(ADMIN).firestore();
  await assertSucceeds(
    setDoc(doc(db, historyPath("foreign-entry", "admin-update")), historyDoc("updated", ADMIN))
  );
});

test("History bleibt unveränderlich", async () => {
  const db = testEnv.authenticatedContext(ADMIN).firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "admin-reject")), historyDoc("updated", ADMIN))
  );
  await assertFails(deleteDoc(doc(db, historyPath("own-entry", "admin-reject"))));
});

// Push-Collections sind komplett serverseitig.
test("Clients kommen nicht an push_devices und push_events", async () => {
  const db = testEnv.authenticatedContext(ADMIN).firestore();
  await assertFails(setDoc(doc(db, "push_devices/some-hash"), { userId: ADMIN }));
  await assertFails(setDoc(doc(db, "push_events/some-event"), { processedAt: serverTimestamp() }));
});

test("Nutzer eines anderen Bezirks darf nichts protokollieren", async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "users", "outsider-uid"), {
      role: "admin",
      jagdbezirkId: "anderer-bezirk",
      displayName: "Outsider",
    });
  });
  const db = testEnv.authenticatedContext("outsider-uid").firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "outsider")), historyDoc("updated", "outsider-uid"))
  );
});

// Mandanten-Grenzen: Ein Admin sieht und verwaltet ausschließlich den eigenen
// Bezirk. Vor dieser Verschärfung konnte jeder Admin alle Nutzer aller Bezirke
// lesen, Nutzer über die jagdbezirkId in den eigenen Bezirk ziehen und fremde
// Bezirks-Dokumente beschreiben.
test("Admin liest Nutzer des eigenen Bezirks, aber keine fremden", async () => {
  const ownDb = testEnv.authenticatedContext(ADMIN).firestore();
  await assertSucceeds(getDoc(doc(ownDb, "users", MEMBER)));

  const foreignDb = testEnv.authenticatedContext(FOREIGN_ADMIN).firestore();
  await assertFails(getDoc(doc(foreignDb, "users", MEMBER)));
});

test("niemand darf die jagdbezirkId eines Nutzers ändern", async () => {
  // Fremder Admin zieht einen Nutzer in den eigenen Bezirk: verboten.
  const foreignDb = testEnv.authenticatedContext(FOREIGN_ADMIN).firestore();
  await assertFails(
    updateDoc(doc(foreignDb, "users", MEMBER), { jagdbezirkId: FOREIGN_BEZIRK })
  );

  // Auch der eigene Admin darf den Bezirk nicht umschreiben …
  const ownDb = testEnv.authenticatedContext(ADMIN).firestore();
  await assertFails(
    updateDoc(doc(ownDb, "users", MEMBER), { jagdbezirkId: FOREIGN_BEZIRK })
  );

  // … normale Verwaltung im eigenen Bezirk bleibt möglich.
  await assertSucceeds(
    updateDoc(doc(ownDb, "users", MEMBER), { displayName: "Member umbenannt" })
  );
});

test("User-Dokumente entstehen nur serverseitig", async () => {
  const db = testEnv.authenticatedContext(ADMIN).firestore();
  await assertFails(
    setDoc(doc(db, "users", "frisch-angelegt"), {
      role: "user",
      jagdbezirkId: BEZIRK,
      displayName: "Client-Anlage",
    })
  );
});

test("Admin schreibt nur das eigene Bezirks-Dokument", async () => {
  const ownDb = testEnv.authenticatedContext(ADMIN).firestore();
  await assertSucceeds(
    setDoc(doc(ownDb, "jagdbezirke", BEZIRK), { name: "GJB Test" }, { merge: true })
  );

  const foreignDb = testEnv.authenticatedContext(FOREIGN_ADMIN).firestore();
  await assertFails(
    setDoc(doc(foreignDb, "jagdbezirke", BEZIRK), { name: "Übernommen" }, { merge: true })
  );
});

test("Eintrag muss den Bezirk des Pfads im jagdbezirkId-Feld tragen", async () => {
  const db = testEnv.authenticatedContext(ADMIN).firestore();
  await assertFails(
    setDoc(
      doc(db, entryPath("wrong-bezirk-field")),
      validEntry({ userId: ADMIN, jagdbezirkId: FOREIGN_BEZIRK, status: "approved" })
    )
  );
  await assertSucceeds(
    setDoc(
      doc(db, entryPath("right-bezirk-field")),
      validEntry({ userId: ADMIN, status: "approved" })
    )
  );
});

test("nicht angemeldet geht gar nichts", async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(
    setDoc(doc(db, historyPath("own-entry", "anon")), historyDoc("updated", "anon"))
  );
  assert.ok(true);
});
