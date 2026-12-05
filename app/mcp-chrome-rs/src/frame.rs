//! Native-messaging framing (4-byte little-endian length + UTF-8 JSON), shared by Chrome's
//! stdin/stdout and the hub connection, so the `host` pipe never has to parse anything.

use std::io::{self, Read};

/// Upper bound for a frame coming from the browser (Chrome allows up to 4 GB; 64 MB as before).
pub const MAX_INBOUND: usize = 64 * 1024 * 1024;
/// Chrome drops the native port if a single host -> browser message exceeds 1 MB.
pub const MAX_TO_BROWSER: usize = 1024 * 1024;

pub fn encode(body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(4 + body.len());
    v.extend_from_slice(&(body.len() as u32).to_le_bytes());
    v.extend_from_slice(body);
    v
}

/// Read one frame body. `Ok(None)` on clean EOF at a frame boundary. A zero or oversized
/// length means the stream is desynchronised: that is an error (the caller drops the
/// connection and the extension reconnects) rather than guessing where the next frame starts.
pub fn read_frame(r: &mut impl Read, max: usize) -> io::Result<Option<Vec<u8>>> {
    let mut hdr = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match r.read(&mut hdr[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    let len = u32::from_le_bytes(hdr) as usize;
    if len == 0 || len > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid frame length {len}"),
        ));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    Ok(Some(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A reader that hands out one byte per read, to exercise partial reads.
    struct Trickle(Vec<u8>, usize);
    impl Read for Trickle {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.1 >= self.0.len() || buf.is_empty() {
                return Ok(0);
            }
            buf[0] = self.0[self.1];
            self.1 += 1;
            Ok(1)
        }
    }

    #[test]
    fn roundtrip_multiple_frames_with_partial_reads() {
        let mut bytes = encode(br#"{"a":1}"#);
        bytes.extend(encode(br#"{"b":"two"}"#));
        let mut r = Trickle(bytes, 0);
        assert_eq!(read_frame(&mut r, 100).unwrap().unwrap(), br#"{"a":1}"#);
        assert_eq!(read_frame(&mut r, 100).unwrap().unwrap(), br#"{"b":"two"}"#);
        assert!(read_frame(&mut r, 100).unwrap().is_none());
    }

    #[test]
    fn header_is_little_endian() {
        assert_eq!(&encode(&[7u8; 258])[..4], &[2, 1, 0, 0]);
    }

    #[test]
    fn rejects_bad_lengths_and_truncation() {
        let mut zero = &[0u8, 0, 0, 0][..];
        assert!(read_frame(&mut zero, 100).is_err());
        let big = encode(&[b'x'; 101]);
        assert!(read_frame(&mut &big[..], 100).is_err());
        let mut trunc = &encode(b"hello")[..6];
        assert!(read_frame(&mut trunc, 100).is_err());
        let mut half_header = &[1u8, 0][..];
        assert!(read_frame(&mut half_header, 100).is_err());
    }
}
