import Image from "next/image";

export default function BrandMark({ className = "" }: { className?: string }) {
  return (
    <Image
      src="/bakedboston-classic-mark.png"
      alt=""
      aria-hidden="true"
      width={48}
      height={48}
      className={`classicBrandMark ${className}`.trim()}
    />
  );
}
