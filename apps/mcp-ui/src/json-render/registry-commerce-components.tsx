import type { Components } from "@json-render/react";
import {
	CarouselContent,
	CarouselDots,
	CarouselNext,
	CarouselPrevious,
	Carousel as EmblaCarousel,
} from "@tedix/widget-ui/carousel";
import type { tedixCatalog } from "./catalog";
import { ContentCardComponent } from "./components/ContentCard";
import { ProductCardComponent } from "./components/ProductCard";
import { StatGroupComponent, type StatItem } from "./components/StatGroup";
import { emitWidgetEvent } from "./emit-widget-event";

export const commerceRenderers = {
	Carousel: ({ props, children }) => {
		// Children are rendered directly (no CarouselItem wrapping).
		// When json-render's `repeat` is on this element, RepeatChildren returns
		// a Fragment that dissolves — each repeated child becomes a direct DOM
		// child of CarouselContent's container, letting Embla detect them as slides.
		// CSS [&>*] applies slide sizing to all direct children uniformly.
		return (
			<EmblaCarousel
				className="w-full overflow-hidden"
				opts={{
					align: "start",
					loop: !!props.loop,
					watchSlides: true,
					watchResize: true,
				}}
				showEdgeGradients={!!props.showArrows}
				enableWheelGestures
				autoPlay={!!props.autoPlay}
				autoPlayDelay={
					typeof props.interval === "number" ? props.interval : undefined
				}
			>
				<CarouselContent className="-ml-3 [&>*]:min-w-0 [&>*]:shrink-0 [&>*]:grow-0 [&>*]:basis-[280px] [&>*]:pl-3">
					{children}
				</CarouselContent>
				{props.showArrows !== false && <CarouselPrevious />}
				{props.showArrows !== false && <CarouselNext />}
				{props.showDots && <CarouselDots />}
			</EmblaCarousel>
		);
	},
	ProductCard: ({ props, on }) => {
		const press = on("press");
		return (
			<ProductCardComponent
				title={props.title}
				image={props.image}
				price={props.price}
				originalPrice={props.originalPrice}
				rating={props.rating}
				ratingCount={props.ratingCount}
				badge={props.badge}
				badgeVariant={props.badgeVariant}
				url={props.url}
				ctaLabel={props.ctaLabel}
				ctaShouldPreventDefault={press.shouldPreventDefault}
				onCtaClick={() => emitWidgetEvent(press.emit)}
			/>
		);
	},
	StatGroup: ({ props }) => (
		<StatGroupComponent
			stats={props.stats as StatItem[]}
			columns={
				props.columns as
					| {
							mobile: number;
							tablet?: number | null;
							desktop?: number | null;
					  }
					| null
					| undefined
			}
		/>
	),
	ContentCard: ({ props, on }) => {
		const press = on("press");
		return (
			<ContentCardComponent
				title={props.title}
				snippet={props.snippet}
				thumbnail={props.thumbnail}
				category={props.category}
				author={props.author}
				date={props.date}
				url={props.url}
				score={props.score}
				shouldPreventDefault={press.shouldPreventDefault}
				onClick={() => emitWidgetEvent(press.emit)}
			/>
		);
	},
} satisfies Partial<Components<typeof tedixCatalog>>;
