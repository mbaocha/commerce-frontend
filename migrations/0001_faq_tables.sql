-- Create FAQ Templates table
CREATE TABLE IF NOT EXISTS `faq_templates` (
  `id` int NOT NULL AUTO_INCREMENT,
  `question` text NOT NULL,
  `scope` varchar(20) NOT NULL,
  `category` varchar(100),
  `business_category` varchar(100),
  `display_order` int DEFAULT 0,
  `is_active` boolean DEFAULT true NOT NULL,
  `placeholder_hint` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `scope_idx` (`scope`),
  INDEX `business_category_idx` (`business_category`)
);

-- Create FAQ Answers table
CREATE TABLE IF NOT EXISTS `faq_answers` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `faq_template_id` int,
  `question` text NOT NULL,
  `answer` text NOT NULL,
  `category` varchar(100),
  `display_order` int DEFAULT 0,
  `is_visible` boolean DEFAULT true NOT NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP NOT NULL,
  PRIMARY KEY (`id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`faq_template_id`) REFERENCES `faq_templates`(`id`) ON DELETE SET NULL,
  UNIQUE KEY `organization_template_unique` (`organization_id`, `faq_template_id`),
  INDEX `organization_idx` (`organization_id`)
);

