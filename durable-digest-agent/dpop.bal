import ballerina/crypto;
import ballerina/io;
import ballerina/lang.array;
import ballerina/time;
import ballerina/uuid;

// DPoP (RFC 9449): the digest app's tokens are bound to a key that only this agent holds. The
// identity provider puts the key's thumbprint in every token it issues to the agent (`cnf.jkt`),
// and binds the refresh token to it too (verified on IS: a refresh without a proof, or with
// another key, is refused). Every token request and every call to the transactions API carries a
// fresh proof: a JWT signed with the key, for that one method and URL, and for that access token.
//
// So a copied access or refresh token is useless without the key. The key must stay the same for
// as long as customers' refresh tokens live: replacing it means every customer consents again.
//
// The key is a P-256 key in PKCS#8 PEM, from
// `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out dpop-key.pem`.
// `ballerina/jwt` can't add the `jwk` header a proof needs, so proofs are built here (ES256).

# The PKCS#8 PEM file holding the agent's P-256 DPoP key. Keep it outside git, like
# `Config.toml`.
configurable string dpopKeyFile = ?;

// Not read-only: a copy would lose the native key. Signing happens under a lock instead.
isolated crypto:PrivateKey dpopPrivateKey = check crypto:decodeEcPrivateKeyFromKeyFile(dpopKeyFile);

final readonly & map<string> dpopPublicJwk = check publicJwkOf(dpopKeyFile);

# The RFC 7638 thumbprint of the agent's DPoP key: the `cnf.jkt` every token issued to it carries.
final string dpopKeyThumbprint = jwkThumbprint(dpopPublicJwk);

// The public key, read from the PKCS#8 file: OpenSSL writes it at the end of the key, as a BIT
// STRING holding the uncompressed point 0x04 || x || y.
isolated function publicJwkOf(string keyFile) returns readonly & map<string>|error {
    string pem = check io:fileReadString(keyFile);
    if !pem.includes("-----BEGIN PRIVATE KEY-----") {
        return error("dpopKeyFile must be a PKCS#8 PEM key (BEGIN PRIVATE KEY): "
            + "openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out dpop-key.pem");
    }
    string body = re `-----[A-Z ]+-----|\s`.replaceAll(pem, "");
    byte[] der = check array:fromBase64(body);
    // The key must be on P-256: another curve would load, then fail every proof. OpenSSL names the
    // curve by its OID, prime256v1 (1.2.840.10045.3.1.7); LibreSSL (macOS's openssl) writes
    // explicit parameters instead, recognised here by P-256's prime modulus.
    string hex = der.toBase16();
    string p256Oid = "06082a8648ce3d030107";
    string p256Prime = "ffffffff00000001000000000000000000000000ffffffffffffffffffffffff";
    if !hex.includes(p256Oid) && !hex.includes(p256Prime) {
        return error("dpopKeyFile must be a P-256 (prime256v1) key: "
            + "openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out dpop-key.pem");
    }
    int n = der.length();
    if n < 68 || der[n - 68] != 0x03 || der[n - 67] != 0x42 || der[n - 66] != 0x00 || der[n - 65] != 0x04 {
        return error("dpopKeyFile must be a P-256 key that includes its public key (as openssl genpkey writes it)");
    }
    return {
        kty: "EC",
        crv: "P-256",
        x: base64Url(der.slice(n - 64, n - 32)),
        y: base64Url(der.slice(n - 32, n))
    };
}

isolated function jwkThumbprint(map<string> jwk) returns string {
    // RFC 7638: the required members only, in lexicographic order, no whitespace.
    string canonical = string `{"crv":"${jwk.get("crv")}","kty":"${jwk.get("kty")}","x":"${jwk.get("x")}","y":"${jwk.get("y")}"}`;
    return base64Url(crypto:hashSha256(canonical.toBytes()));
}

# A DPoP proof for one request.
#
# + method - The HTTP method, for example `POST`
# + url - The request URL, without query or fragment
# + accessToken - The access token the request carries, if any: the proof then commits to it (`ath`)
# + return - The proof, a signed JWT, or an error
isolated function dpopProof(string method, string url, string? accessToken = ()) returns string|error {
    map<json> header = {typ: "dpop+jwt", alg: "ES256", jwk: dpopPublicJwk};
    map<json> claims = {jti: uuid:createType4AsString(), htm: method, htu: url, iat: time:utcNow()[0]};
    if accessToken is string {
        claims["ath"] = base64Url(crypto:hashSha256(accessToken.toBytes()));
    }
    string signingInput = string `${base64Url(header.toJsonString().toBytes())}.${base64Url(claims.toJsonString().toBytes())}`;
    byte[] & readonly derSignature;
    lock {
        derSignature = (check crypto:signSha256withEcdsa(signingInput.toBytes(), dpopPrivateKey)).cloneReadOnly();
    }
    return string `${signingInput}.${base64Url(check rawEcdsaSignature(derSignature))}`;
}

// JWS wants an ECDSA signature as r || s, 32 bytes each. Java produces DER:
// SEQUENCE { INTEGER r, INTEGER s }, with each integer minimal (a leading zero when its top bit
// is set). For P-256 every length fits in one byte.
isolated function rawEcdsaSignature(byte[] der) returns byte[]|error {
    if der.length() < 8 || der[0] != 0x30 || der[2] != 0x02 {
        return error("Unexpected ECDSA signature encoding");
    }
    int rLength = der[3];
    int sTag = 4 + rLength;
    if sTag + 2 > der.length() || der[sTag] != 0x02 {
        return error("Unexpected ECDSA signature encoding");
    }
    int sLength = der[sTag + 1];
    if sTag + 2 + sLength != der.length() {
        return error("Unexpected ECDSA signature encoding");
    }
    byte[] r = check fixedWidth(der.slice(4, 4 + rLength));
    byte[] s = check fixedWidth(der.slice(sTag + 2, sTag + 2 + sLength));
    return [...r, ...s];
}

isolated function fixedWidth(byte[] integer) returns byte[]|error {
    byte[] value = integer;
    while value.length() > 32 && value[0] == 0 {
        value = value.slice(1);
    }
    if value.length() > 32 {
        return error("Unexpected ECDSA signature encoding");
    }
    byte[] padded = [];
    foreach int i in 0 ..< 32 - value.length() {
        padded.push(0);
    }
    return [...padded, ...value];
}
