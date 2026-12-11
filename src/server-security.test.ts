// Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { adminRefusal, effectiveRole, isRole } from "./server-security.ts";

const u = (id: string, role: string, is_admin = 0) => ({ id, role, is_admin });

test("effectiveRole treats is_admin as super admin and unknown roles as user", () => {
  assert.equal(effectiveRole(u("a", "user", 1)), "super_admin");
  assert.equal(effectiveRole(u("a", "admin")), "admin");
  assert.equal(effectiveRole(u("a", "owner")), "user");
  assert.equal(effectiveRole(null), "user");
});

test("isRole accepts only the four real roles", () => {
  for (const role of ["user", "moderator", "admin", "super_admin"]) assert.equal(isRole(role), true);
  for (const bad of ["constructor", "toString", "__proto__", "hasOwnProperty", "", "Admin", null, 3]) {
    assert.equal(isRole(bad), false, String(bad));
  }
  assert.equal(effectiveRole(u("a", "constructor")), "user");
});

test("nobody takes admin actions on their own account", () => {
  assert.ok(adminRefusal(u("a", "super_admin"), u("a", "super_admin")));
  assert.ok(adminRefusal(u("a", "admin"), u("a", "admin")));
});

test("admins act only on lower roles", () => {
  const admin = u("admin", "admin");
  assert.equal(adminRefusal(admin, u("x", "user")), null);
  assert.equal(adminRefusal(admin, u("x", "moderator")), null);
  assert.ok(adminRefusal(admin, u("x", "admin")));
  assert.ok(adminRefusal(admin, u("x", "super_admin")));
  assert.ok(adminRefusal(admin, u("x", "user", 1)), "legacy is_admin counts as super admin");
});

test("moderators act only on members", () => {
  const mod = u("mod", "moderator");
  assert.equal(adminRefusal(mod, u("x", "user")), null);
  assert.ok(adminRefusal(mod, u("x", "moderator")));
});

test("super admins act on anyone else", () => {
  const sa = u("sa", "user", 1);
  for (const role of ["user", "moderator", "admin", "super_admin"]) assert.equal(adminRefusal(sa, u("x", role)), null);
});
