export interface RawPackageCandidate {
	source: "dnf" | "apt" | "pacman" | "flatpak" | "zypper" | "snap";
	name: string;
	arch?: string;
	branch?: string;
	currentVersion: string;
	newVersion: string;
	origin?: string;
	downloadBytes?: number;
}
