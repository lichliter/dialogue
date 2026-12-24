"use strict";
class CaptionProcessor extends AudioWorkletProcessor {
    epoch = -1;
    // Send each 32 ms detector frame as soon as it is ready.
    samples = new Int16Array(512);
    used = 0;
    firstFrame = 0;
    constructor() {
        super();
        this.port.onmessage = ({ data }) => {
            this.epoch = data.epoch;
            this.used = 0;
        };
    }
    process(inputs, outputs) {
        const mono = inputs[0]?.[0];
        if (this.epoch < 0)
            return true;
        const frames = mono?.length ?? outputs[0][0].length;
        for (let i = 0; i < frames; i++) {
            if (this.used === 0)
                this.firstFrame = currentFrame + i;
            const sample = Math.max(-1, Math.min(1, mono?.[i] ?? 0));
            this.samples[this.used++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
            if (this.used === this.samples.length) {
                this.port.postMessage({ epoch: this.epoch, frame: this.firstFrame, pcm: this.samples }, [this.samples.buffer]);
                this.samples = new Int16Array(512);
                this.used = 0;
            }
        }
        // Unwritten output stays silent. Only the original-rate graph supplies audible samples.
        return true;
    }
}
registerProcessor("dialogue-pcm", CaptionProcessor);
