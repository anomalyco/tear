//! Normative simplicity-ordered Unicode scalar character table (§4.5, data/char_table.json).

/// Character sets supported by tear_pbt::gen::string (§4.5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Charset {
    Alphanumeric,
    AsciiPrintable,
    Ascii,
    Unicode,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct CharSegment {
    pub start: u32,
    pub end: u32,
    pub rank_offset: u64,
}

const UNICODE_SEGMENTS: [CharSegment; 36] = [
    CharSegment {
        start: 97,
        end: 122,
        rank_offset: 0,
    }, // ascii_lower
    CharSegment {
        start: 65,
        end: 90,
        rank_offset: 26,
    }, // ascii_upper
    CharSegment {
        start: 48,
        end: 57,
        rank_offset: 52,
    }, // ascii_digit
    CharSegment {
        start: 32,
        end: 32,
        rank_offset: 62,
    }, // space
    CharSegment {
        start: 33,
        end: 47,
        rank_offset: 63,
    }, // ascii_punct_1
    CharSegment {
        start: 58,
        end: 64,
        rank_offset: 78,
    }, // ascii_punct_2
    CharSegment {
        start: 91,
        end: 96,
        rank_offset: 85,
    }, // ascii_punct_3
    CharSegment {
        start: 123,
        end: 126,
        rank_offset: 91,
    }, // ascii_punct_4
    CharSegment {
        start: 10,
        end: 10,
        rank_offset: 95,
    }, // lf
    CharSegment {
        start: 13,
        end: 13,
        rank_offset: 96,
    }, // cr
    CharSegment {
        start: 9,
        end: 9,
        rank_offset: 97,
    }, // tab
    CharSegment {
        start: 0,
        end: 0,
        rank_offset: 98,
    }, // nul
    CharSegment {
        start: 1,
        end: 8,
        rank_offset: 99,
    }, // ascii_ctrl_1
    CharSegment {
        start: 11,
        end: 12,
        rank_offset: 107,
    }, // ascii_ctrl_2
    CharSegment {
        start: 14,
        end: 31,
        rank_offset: 109,
    }, // ascii_ctrl_3
    CharSegment {
        start: 127,
        end: 127,
        rank_offset: 127,
    }, // del
    CharSegment {
        start: 160,
        end: 255,
        rank_offset: 128,
    }, // latin1_supplement
    CharSegment {
        start: 128,
        end: 159,
        rank_offset: 224,
    }, // c1_controls
    CharSegment {
        start: 768,
        end: 879,
        rank_offset: 256,
    }, // combining_diacriticals
    CharSegment {
        start: 8203,
        end: 8207,
        rank_offset: 368,
    }, // zero_width_and_bidi_marks
    CharSegment {
        start: 8234,
        end: 8238,
        rank_offset: 373,
    }, // bidi_embeddings_overrides
    CharSegment {
        start: 65279,
        end: 65279,
        rank_offset: 378,
    }, // bom
    CharSegment {
        start: 55291,
        end: 55295,
        rank_offset: 379,
    }, // bmp_pre_surrogate_edge
    CharSegment {
        start: 57344,
        end: 57348,
        rank_offset: 384,
    }, // private_use_start_edge
    CharSegment {
        start: 65533,
        end: 65535,
        rank_offset: 389,
    }, // specials_and_nonchars
    CharSegment {
        start: 65536,
        end: 65540,
        rank_offset: 392,
    }, // astral_start_edge
    CharSegment {
        start: 128512,
        end: 128591,
        rank_offset: 397,
    }, // emoticons
    CharSegment {
        start: 1114107,
        end: 1114111,
        rank_offset: 477,
    }, // max_scalar_edge
    CharSegment {
        start: 256,
        end: 767,
        rank_offset: 482,
    }, // unicode_rest_0
    CharSegment {
        start: 880,
        end: 8202,
        rank_offset: 994,
    }, // unicode_rest_1
    CharSegment {
        start: 8208,
        end: 8233,
        rank_offset: 8317,
    }, // unicode_rest_2
    CharSegment {
        start: 8239,
        end: 55290,
        rank_offset: 8343,
    }, // unicode_rest_3
    CharSegment {
        start: 57349,
        end: 65278,
        rank_offset: 55395,
    }, // unicode_rest_4
    CharSegment {
        start: 65280,
        end: 65532,
        rank_offset: 63325,
    }, // unicode_rest_5
    CharSegment {
        start: 65541,
        end: 128511,
        rank_offset: 63578,
    }, // unicode_rest_6
    CharSegment {
        start: 128592,
        end: 1114106,
        rank_offset: 126549,
    }, // unicode_rest_7
];

const EDGES_ALNUM: &[u64] = &[];
const EDGES_PRINTABLE: &[u64] = &[62, 64, 67, 69, 86];
const EDGES_ASCII: &[u64] = &[98, 95, 62, 64, 67, 69, 86, 127];
const EDGES_UNICODE: &[u64] = &[
    98, 95, 62, 64, 67, 69, 86, 127, 201, 257, 368, 377, 383, 384, 378, 389, 391, 392, 463, 481,
];

impl Charset {
    pub fn parse(name: &str) -> Result<Self, String> {
        match name {
            "alphanumeric" => Ok(Self::Alphanumeric),
            "ascii_printable" => Ok(Self::AsciiPrintable),
            "ascii" => Ok(Self::Ascii),
            "unicode" => Ok(Self::Unicode),
            _ => Err(format!("unknown charset: {name}")),
        }
    }

    #[inline]
    pub const fn size(self) -> u64 {
        match self {
            Self::Alphanumeric => 62,
            Self::AsciiPrintable => 95,
            Self::Ascii => 128,
            Self::Unicode => 1_112_064,
        }
    }

    #[inline]
    pub(crate) fn segments(self) -> &'static [CharSegment] {
        match self {
            Self::Alphanumeric => &UNICODE_SEGMENTS[..3],
            Self::AsciiPrintable => &UNICODE_SEGMENTS[..8],
            Self::Ascii => &UNICODE_SEGMENTS[..16],
            Self::Unicode => &UNICODE_SEGMENTS[..36],
        }
    }

    #[inline]
    pub(crate) const fn edge_ranks(self) -> &'static [u64] {
        match self {
            Self::Alphanumeric => EDGES_ALNUM,
            Self::AsciiPrintable => EDGES_PRINTABLE,
            Self::Ascii => EDGES_ASCII,
            Self::Unicode => EDGES_UNICODE,
        }
    }

    /// Maps simplicity rank r in 0..size() to its Unicode scalar value (§4.5).
    #[inline]
    pub fn rank_to_char(self, rank: u64) -> char {
        assert!(rank < self.size(), "character rank out of charset bounds");
        let segs = self.segments();
        let idx = segs.partition_point(|s| s.rank_offset <= rank) - 1;
        let seg = segs[idx];
        let cp = seg.start + ((rank - seg.rank_offset) as u32);
        char::from_u32(cp).expect("char_table contains only valid Unicode scalar values")
    }

    /// Maps a Unicode scalar value back to its simplicity rank in this charset, if present.
    pub fn char_to_rank(self, ch: char) -> Option<u64> {
        let cp = ch as u32;
        for seg in self.segments() {
            if seg.start <= cp && cp <= seg.end {
                return Some(seg.rank_offset + u64::from(cp - seg.start));
            }
        }
        None
    }
}
