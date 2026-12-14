// Both HUDs use the same lens. The native renderer expects physical pixels.
module.exports = function glassMaterial(dpr) {
	return { dpr, cornerRadius: 20 * dpr, blurSigma: 4 * dpr,
		displacementScale: 46 * dpr, aberrationIntensity: 0.55, saturation: 1.1 };
};
