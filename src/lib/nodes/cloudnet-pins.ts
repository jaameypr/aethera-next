/**
 * What a CloudNet node installs besides the runner, pinned in the panel's
 * source, so that a VM runs nothing it could not check:
 *
 * - CloudNet itself in dev mode, which runs ./cloudnet.jar and never updates
 *   from the launcher's moving branch: the launcher from the release's zip,
 *   the node and the Bridge from Maven Central (immutable, signed, and the
 *   same bytes as the launcher's own), and the REST module from its release.
 *   Each is pinned by its SHA-256, which names the exact bytes.
 * - Temurin from Adoptium's apt repository, signed by the key below (its
 *   fingerprint ADOPTIUM_FINGERPRINT), embedded rather than downloaded.
 * - The system's own packages, from the distribution.
 *
 * install-cloudnet.ts writes these values into the install script.
 */

/** The CloudNet release a node runs; the runner reports it as cloudnetVersion. */
export const CLOUDNET_VERSION = "4.0.0-RC17";

export interface CloudnetFile {
  /** The name it is downloaded as. */
  name: string;
  /** https only. */
  url: string;
  /** Of the download: 64 lower-case hex digits. */
  sha256: string;
  /** Where it goes in CloudNet's folder; "zip:<file>" takes that file out of the zip, at the top. */
  to: string;
}

/** The four files of a CloudNet node, in its folder (/opt/cloudnet). */
export const CLOUDNET_FILES: readonly CloudnetFile[] = [
  {
    name: "CloudNet.zip",
    url: "https://github.com/CloudNetService/CloudNet/releases/download/4.0.0-RC17/CloudNet.zip",
    sha256: "30a2139949df73121c27d6af38917ffccaee646673a82f2ba290d539f71d0bf1",
    to: "zip:launcher.jar",
  },
  {
    name: "node-impl-4.0.0-RC17-all.jar",
    url: "https://repo1.maven.org/maven2/eu/cloudnetservice/cloudnet/node-impl/4.0.0-RC17/node-impl-4.0.0-RC17-all.jar",
    sha256: "88025ba623522f7162c81c33bb70180ed3d9e4a5a2da83825d981d30524145da",
    to: "cloudnet.jar",
  },
  {
    name: "cloudnet-rest.jar",
    url: "https://github.com/CloudNetService/module-rest/releases/download/0.5.1/cloudnet-rest.jar",
    sha256: "322649f0b46d2668a1b37f818453d9e00233d2cb9d3b8b8c53c259d2710dc747",
    to: "modules/CloudNet-Rest.jar",
  },
  {
    name: "bridge-impl-4.0.0-RC17-all.jar",
    url: "https://repo1.maven.org/maven2/eu/cloudnetservice/cloudnet/bridge-impl/4.0.0-RC17/bridge-impl-4.0.0-RC17-all.jar",
    sha256: "bca851a8b15a47900147d6ebc6dac87ac31fde0d573f09bf7e7d0f1e103aa3b9",
    to: "modules/CloudNet-Bridge.jar",
  },
];

/** Adoptium's apt repository, for the distribution's codename. */
export const ADOPTIUM_REPOSITORY = "https://packages.adoptium.net/artifactory/deb";

/** The fingerprint of ADOPTIUM_KEY. */
export const ADOPTIUM_FINGERPRINT = "3B04D753C9050D9A5D343F39843C48A565F8F04B";

/**
 * Adoptium's apt key, armored, as https://packages.adoptium.net/artifactory/api/gpg/key/public
 * served it (1793 bytes, SHA-256 a46d5d3ab75c3c86dddf1bfd2957a067a24b1c6b2d2ed2bc69294bf970c5160b).
 * apt takes the armored form in `signed-by` on Debian 12 and Ubuntu 22.04 and later.
 */
export const ADOPTIUM_KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mQENBGGTvTQBCAC6ey144n7CG8foafF6mwgIBN1fIm1ILZDuGS4tMr0/XI8pgJnT
QvsPxZWEvtSm7bEMObzEoZJcXwjBcJl1B0ui8k5kHMTI75gCmZPsoKLFWIEpuRBQ
PBocusw80apDmLnNDQLVQvDFtEua5gaNa/fRw9YsmBoXBqvgrjFUIdGyWoQvH5+a
9OYlWD9n5VV0gnVMb+aclwVzB/zJw3kHGSgzuMtlAHeQiah7Y8yomQn/UIX8yqDf
+11sP3+c87YcjkRqImRTtmKEDcEtGPAIXC6SYA+uEEkbYE0Fy0chkvtnVWJ597fa
Epai4rnICU8zoJ6X5z3v1aM2WerhX9oq9X8PABEBAAG0QEFkb3B0aXVtIEdQRyBL
ZXkgKERFQi9SUE0gU2lnbmluZyBLZXkpIDx0ZW11cmluLWRldkBlY2xpcHNlLm9y
Zz6JAVIEEwEIADwWIQQ7BNdTyQUNml00PzmEPEilZfjwSwUCYZO9NAIbAwULCQgH
AgMiAgEGFQoJCAsCBBYCAwECHgcCF4AACgkQhDxIpWX48Et4AggAjjJzYWuKV3nG
7ngInngl8G/m9JoHr7BmwgcQXYhdy5hVkMcUx5JLeXz2LMBUH/F2nD595hgjMabk
kVib20X8lq9RsNbdfc2hBcWU6qyHKxsIqT4boI2/XDyEzzMyyZWWNGo/27Ci7Xmj
pWu31nh0pDdPqdyWDIKojbVVnxlCRY8as8Sm+1ufi709KCi4MuwHNsUlCSwb/fju
NKeHkrHbLcHKUUIEcmTSKRWrpMYBzm1HYOGBz4xPuELwUfUp71ehfoyBZlp6RDRf
l5TYI1FmCyHuvjNhrJgWv7bOTcf8yObGY+TEUhzc4xQqCrF4ur9d3opvsuPBQsv+
Klqi5KSZgrkBDQRhk700AQgAq14okly8cFrpYVenEQPiB75AUZfKRpMduiR6IxAj
SKcH7aSoFZ9AubUEBVpZsyT5svxoEPe1i4TdbF+m9FGy42EcOlLa3ArLTj5H8FRl
UdGZB9I5mk4GptOzPM+aHMMu92vW/ZwjuS8DvOiQSp+cUmG1EqOMJSM7e/4BM71z
E+OKaVJCj79pEzhG3SK/IC/OlxxyETT66NSfYJd7Sw5R6Vr19am/uNU690W0CJ+q
VQeFpmDMr7LnfdFRIh+lJe05+PvWXeidkGjox5cbG52wf8aRIR/FgkfcFvqRMN1f
B+dVOWueloUeVAnzcUznOKmUEs7LP9ObJhYHHgup4IAU2wARAQABiQE2BBgBCAAg
FiEEOwTXU8kFDZpdND85hDxIpWX48EsFAmGTvTQCGwwACgkQhDxIpWX48EvXHQf/
Q0nZsGDXnZHiBoojeSdpkO7WBjMIP3w1GdLvRpPQrS8TfOPbZuoevzCNh38Y3gwF
yelJspvzDQrBXhgkzAGlucYg8Y7KHa5Ebm7iDgMzc37L1hYSZTYCqwd7aowfgy34
hOk3B67LffkJpIh738Oa9CtlwxQ9xcytmBmQ1fBBOwm/9IhAwHPQuydYIs4DxWbj
0MGSP4fDntU7e4UjsHNmhudDcYol0FaqdHHIIB9C/G4CzetRwHFOn3b4JwXMU7YU
6aJA3mXhi3hggMC3wkT2HHZ/TquuOdNc02fypWOCDOHz0alBBJNqoVUNFNqU3tfJ
wI4qF/KKq9BfyfucAs0ykA==
=szki
-----END PGP PUBLIC KEY BLOCK-----`;

/** Every Java a Minecraft service may need; CloudNet's node itself runs on 25. */
export const JAVA_PACKAGES = ["temurin-8-jre", "temurin-17-jre", "temurin-21-jre", "temurin-25-jre"] as const;

/** The Java CloudNet's node runs on, and its jvmCommand: one of JAVA_PACKAGES. */
export const NODE_JAVA_PACKAGE = "temurin-25-jre";

/**
 * From the distribution, before anything else: the runner's executable
 * needs libatomic1 (Node 25 and later), the install itself curl, openssl
 * (its signature check and the REST password), unzip and ss (iproute2),
 * and the node's firewall is ufw. wireguard-tools is `wg` alone, which runs
 * nothing by itself: the root helper uses it once the network has a second
 * node.
 */
export const BASE_PACKAGES = ["ca-certificates", "curl", "openssl", "libatomic1", "ufw", "unzip", "iproute2", "wireguard-tools"] as const;

/** Free space the install wants on the filesystem of /opt: CloudNet's folder grows with its services. */
export const CLOUDNET_FREE_GIB = 4;
