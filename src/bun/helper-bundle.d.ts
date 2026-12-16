declare module "*.py" {
	const source: string;
	export default source;
}

declare module "*.policy" {
	const xml: string;
	export default xml;
}

declare module "*prune-helper-session" {
	const entry: string;
	export default entry;
}

declare module "*prune-helper-firmware" {
	const entry: string;
	export default entry;
}
