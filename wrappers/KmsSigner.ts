import { execFile } from 'child_process';
import { HashSigner } from './KmsWallet';

export type AwsCli = (args: string[]) => Promise<string>;

const KEY_SPEC = 'ECC_NIST_EDWARDS25519';
// The pure EdDSA of the two: ED25519_PH_SHA_512 is HashEdDSA, which check_signature in the TVM does not verify.
const ALGORITHM = 'ED25519_SHA_512';
// SubjectPublicKeyInfo of an Ed25519 key (RFC 8410) is this prefix followed by the 32 bytes of the key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function ed25519KeyFromSpki(der: Buffer): Buffer {
  if (der.length !== ED25519_SPKI_PREFIX.length + 32 || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('KMS returned something that is not an Ed25519 public key');
  }
  return Buffer.from(der.subarray(ED25519_SPKI_PREFIX.length));
}

export function kmsSigner(keyId: string, aws: AwsCli): HashSigner {
  return {
    async publicKey() {
      const res = JSON.parse(await aws(['kms', 'get-public-key', '--key-id', keyId, '--output', 'json'])) as {
        KeySpec?: string; SigningAlgorithms?: string[]; PublicKey: string;
      };
      if (res.KeySpec !== KEY_SPEC) throw new Error(`KMS key ${keyId} is ${res.KeySpec}, expected ${KEY_SPEC}`);
      if (!res.SigningAlgorithms?.includes(ALGORITHM)) throw new Error(`KMS key ${keyId} does not sign with ${ALGORITHM}`);
      return ed25519KeyFromSpki(Buffer.from(res.PublicKey, 'base64'));
    },
    async sign(hash) {
      if (hash.length !== 32) throw new Error(`Only a 32-byte cell hash goes to KMS, got ${hash.length} bytes`);
      const res = JSON.parse(await aws([
        'kms', 'sign', '--key-id', keyId, '--message', hash.toString('base64'), '--message-type', 'RAW',
        '--signing-algorithm', ALGORITHM, '--cli-binary-format', 'base64', '--output', 'json',
      ])) as { SigningAlgorithm?: string; Signature: string };
      if (res.SigningAlgorithm !== ALGORITHM) throw new Error(`KMS signed with ${res.SigningAlgorithm}, expected ${ALGORITHM}`);
      const signature = Buffer.from(res.Signature, 'base64');
      if (signature.length !== 64) throw new Error(`KMS returned a signature of ${signature.length} bytes, an Ed25519 signature is 64 raw bytes`);
      return signature;
    },
  };
}

// An expired SSO session makes the CLI wait for a browser login that nobody sees.
const AWS_CLI_TIMEOUT_MS = 120_000;

export function awsCli(profile?: string, region?: string, command = 'aws'): AwsCli {
  const common = [...(profile ? ['--profile', profile] : []), ...(region ? ['--region', region] : [])];
  return (args) => new Promise((resolve, reject) => {
    execFile(command, [...args, ...common], { timeout: AWS_CLI_TIMEOUT_MS }, (error, stdout, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)));
  });
}
