import PathOrderSequencer from "./path-order-sequencer.mjs";

export default {
  test: {
    include: ["vitest-*.ts"],
    sequence: { sequencer: PathOrderSequencer },
  },
};
