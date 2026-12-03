/**
 * Symmetric encryption helpers for data stored at rest on the client.
 *
 * Format: nonce (24 bytes) || nacl.secretbox(plaintext, nonce, key)
 * Key: 32-byte nacl.secretbox key, e.g. from deriveStorageKey().
 */
import nacl from 'tweetnacl'

/** Bytes added to a plaintext by encryptBlob (nonce + Poly1305 tag). */
export const BLOB_OVERHEAD = nacl.secretbox.nonceLength + nacl.secretbox.overheadLength

/**
 * Encrypt a blob: nonce (24 B) || nacl.secretbox(plaintext, nonce, key).
 */
export function encryptBlob(plaintext: Uint8Array, key: Uint8Array): Uint8Array {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength)
  const ciphertext = nacl.secretbox(plaintext, nonce, key)
  const out = new Uint8Array(nonce.length + ciphertext.length)
  out.set(nonce)
  out.set(ciphertext, nonce.length)
  return out
}

/**
 * Decrypt a blob produced by encryptBlob. Throws on wrong key or tampering.
 */
export function decryptBlob(encrypted: Uint8Array, key: Uint8Array): Uint8Array {
  if (encrypted.length < nacl.secretbox.nonceLength) {
    throw new Error('decryptBlob: blob too short to contain a nonce')
  }
  const nonce = encrypted.subarray(0, nacl.secretbox.nonceLength)
  const ciphertext = encrypted.subarray(nacl.secretbox.nonceLength)
  const plaintext = nacl.secretbox.open(ciphertext, nonce, key)
  if (plaintext === null) {
    throw new Error('decryptBlob: decryption failed (wrong key or corrupted data)')
  }
  return plaintext
}
