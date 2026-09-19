/**
 * A fallback thought signature for a replayed function call whose real one is gone.
 *
 * Gemini 3.x refuses a replayed functionCall carrying no thoughtSignature at all —
 * a flat 400, "Function call is missing a thought_signature in functionCall parts" —
 * and there are ordinary situations where the real one is simply not available: a
 * router restart, a conversation picked up on another worker, an entry evicted from
 * the cache. The signature cannot be recomputed, so without a fallback those turns
 * can only fail, and an agent on the other end retries until it gives up.
 *
 * This is the value the reference implementation ships for exactly this case. It is
 * a last resort only: a signature the client carried, or one this router captured,
 * always wins over it.
 *
 * Only the FIRST function call of a turn is given it. A model that calls several
 * tools at once signs the first and leaves the siblings bare, and both the reference
 * implementation and CLIProxyAPI apply their fallback on the same single call.
 */
export const DEFAULT_THOUGHT_SIGNATURE =
  "CiQBjz1rX/AlslZWMe5RgBt4Tv9j4+YNZTTez+JH2/+5oAlICygKXgGPPWtf7/Sux9eLYap/bmYAdPqFThLXj+l7o0DLu/hdgU98MA9ZrlRDNHXx+T0tuY8AcnjPZbiDyOq2bE11Fjhsk6p5axqayaapC/Pt9GczcgIQf1z15WTxCeKWAPYKYQGPPWtfDYj0nlNFNoTlU39RC91Z16xFKJ2MLEmkm+NvimsoOJ6be3g2BssNPtJ/9BKDXRA5cVs17tBeeW72lH8TMB5999udtxHM2SiUsnWsrHlfVuGSCpNQQ+5REw8HNvEKkgEBjz1rXzBNWrqZGbjun55K+vgYPBhJO2qZ67uRWXUA5/qcU12U/mbi5XoA3swoxYE8LEXfZvFFC9WG/W28QNCA0Qd4Trk/WkWiAwZmB8a84Fs14rkv3wqyxwFavPkJorqurAfd2XzGiFy0sB0ITCOPYi1HzDGV5WfXk6b9k+jT66/RuzGa8EcSOWo/QtC3Bkhgowo4AY89a1/f/tw8A02zjIoK7JVDAbf8W4UfmbApJJhwXIiGtu1M0JItObx7g2reYqT+HHL2Q/R4VDc=";
