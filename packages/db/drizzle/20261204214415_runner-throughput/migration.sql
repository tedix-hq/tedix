CREATE TABLE `runner_throughput` (
	`organization_id` text NOT NULL,
	`machine_name` text NOT NULL,
	`hour` integer NOT NULL,
	`source_id` text NOT NULL,
	`revision` integer NOT NULL,
	`snapshot` text NOT NULL,
	CONSTRAINT `runner_throughput_pk` PRIMARY KEY(`organization_id`, `machine_name`, `hour`, `source_id`),
	CONSTRAINT `fk_runner_throughput_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
