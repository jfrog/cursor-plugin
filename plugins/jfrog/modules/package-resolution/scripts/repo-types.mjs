// Package-type constants shared by resolver and workspace overlay.

export const PACKAGE_TYPES = [
  "npm",
  "pypi",
  "maven",
  "gradle",
  "go",
  "docker",
  "helm",
  "nuget",
];

/**
 * Session verify causes that prove the key itself is wrong. 401/403, 5xx and
 * unreachable are credential or service problems; replacing or dropping the
 * key there would discard a valid choice.
 */
export const BROKEN_KEY_CAUSES = new Set([
  "not-found",
  "package-type-mismatch",
]);

const SAFE_REPO_KEY = /^[A-Za-z0-9._-]+$/;

export function isSafeRepoKey(value) {
  return typeof value === "string" && SAFE_REPO_KEY.test(value);
}

const TYPE_PACKAGE_TYPE = {
  npm: "npm",
  pypi: "pypi",
  maven: "maven",
  gradle: "gradle",
  go: "go",
  docker: "docker",
  // Artifactory reports classic Helm repos as `helm` and OCI ones as `helmoci`.
  helm: ["helm", "helmoci"],
  nuget: "nuget",
};

export function repoMatchesPackageType(config, type) {
  const expected = TYPE_PACKAGE_TYPE[type];
  if (!expected || !config?.packageType) return true;
  const actual = String(config.packageType).toLowerCase();
  return Array.isArray(expected)
    ? expected.includes(actual)
    : actual === expected;
}

/**
 * Helm repo layout from the verified repo config. OCI is the default: only a
 * repo Artifactory reports as `helm` (index.yaml, `helm repo add`) is classic.
 * @param {{ packageType?: string } | null | undefined} config
 * @returns {"oci" | "classic"}
 */
export function helmLayoutOf(config) {
  return String(config?.packageType ?? "").toLowerCase() === "helm"
    ? "classic"
    : "oci";
}
